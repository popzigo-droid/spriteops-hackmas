#!/usr/bin/env node
/**
 * Reproducible syntax, Law #9 hygiene, and real latency/memory benchmark script.
 * Zero external dependencies. No synthetic load loops — runs bounded real operations only.
 */
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { createInitialFleetState, createSampleSnapshotPair } from '../src/constants.mjs';
import { evaluateBudgetGuard } from '../src/budgetGuard.mjs';
import { calculateFleetPlan } from '../src/planner.mjs';
import { diffSnapshots } from '../src/snapshotDiff.mjs';
import { createSpriteOpsServer } from '../src/server.mjs';
import { invokeSpritesConnector } from '../src/spritesConnector.mjs';

const ROOT_DIR = resolve(import.meta.dirname, '..');
const BENCH_ONLY = process.argv.includes('--bench-only');
const JSON_OUT = process.argv.includes('--json');

function collectFiles(dir, exts, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === 'tmp' || entry.name === 'coverage') {
      continue;
    }
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectFiles(full, exts, out);
    } else if (exts.some((ext) => entry.name.endsWith(ext) || entry.name === ext)) {
      out.push(full);
    }
  }
  return out;
}

function runSyntaxChecks() {
  const mjsFiles = collectFiles(ROOT_DIR, ['.mjs']);
  for (const file of mjsFiles) {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
  }
  return { checked: mjsFiles.length, ok: true };
}

function runHygieneScan() {
  const files = collectFiles(ROOT_DIR, [
    '.mjs', '.js', '.html', '.css', '.json', '.md', '.toml', '.svg', 'Dockerfile', '.dockerignore', '.gitignore',
  ]);
  const forbidden = [
    { label: 'windows_user_path', re: /[A-Z]:\\Users\\/i },
    { label: 'private_lan_ip', re: /\b192\.168\.\d+\.\d+\b/ },
    { label: 'internal_vault_ref', re: /\bPRIVATE_(?:VAULT|SECRETS|INTERNAL)\b/i },
    { label: 'private_user_handle', re: /\bprivate_local_user\b/i },
    { label: 'raw_private_key_block', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
    { label: 'raw_openai_key', re: /\bsk-[A-Za-z0-9]{20,}\b/ },
    { label: 'raw_github_token', re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/ },
    { label: 'raw_slack_token', re: /\bxox[baprs]-[A-Za-z0-9-]{20,}\b/ },
    { label: 'raw_aws_key', re: /\bAKIA[0-9A-Z]{16}\b/ },
  ];
  const hits = [];
  for (const file of files) {
    if (!statSync(file).isFile()) continue;
    const content = readFileSync(file, 'utf8');
    for (const rule of forbidden) {
      if (rule.re.test(content)) {
        hits.push({ file: file.replace(ROOT_DIR, '').replace(/^[/\\]/, ''), rule: rule.label });
      }
    }
  }
  return { scannedFiles: files.length, hits, ok: hits.length === 0 };
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx] * 1000) / 1000;
}

function measure(iterations, fn) {
  const times = [];
  for (let i = 0; i < iterations; i += 1) {
    const t0 = performance.now();
    fn();
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  return {
    iterations,
    p50Ms: percentile(times, 50),
    p95Ms: percentile(times, 95),
    maxMs: Math.round(times[times.length - 1] * 1000) / 1000,
  };
}

async function measureHttp() {
  const { server, closeAll } = createSpriteOpsServer();
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    const healthTimes = [];
    let lastHealth = null;
    for (let i = 0; i < 20; i += 1) {
      const t0 = performance.now();
      const r = await fetch(`${baseUrl}/api/health`);
      lastHealth = await r.json();
      healthTimes.push(performance.now() - t0);
    }
    healthTimes.sort((a, b) => a - b);

    const tConn = performance.now();
    const connResp = await fetch(`${baseUrl}/api/connector/invoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'github', gateway: 'v2', connectionId: 'bench-conn' }),
    });
    const connData = await connResp.json();
    const connMs = Math.round((performance.now() - tConn) * 1000) / 1000;

    return {
      healthStatus: lastHealth?.ok === true ? 'ok' : 'fail',
      healthP50Ms: percentile(healthTimes, 50),
      healthP95Ms: percentile(healthTimes, 95),
      connectorInvokeMs: connMs,
      connectorStatus: connResp.status,
      zeroSecrets: connData?.result?.zeroSecretsInContainer === true,
      serverRssMb: lastHealth?.memoryRssMb ?? null,
    };
  } finally {
    await closeAll();
  }
}

async function main() {
  const syntax = BENCH_ONLY ? null : runSyntaxChecks();
  const hygiene = BENCH_ONLY ? null : runHygieneScan();

  const fleet = createInitialFleetState();
  const { base, target } = createSampleSnapshotPair();

  const benchPlan = measure(100, () =>
    calculateFleetPlan({ mode: 'sprites', instances: 4, activeHoursPerDay: 2, storageGb: 2, maxUsd: 10 }),
  );
  const benchGuard = measure(100, () => evaluateBudgetGuard(fleet, { maxUsd: 5 }));
  const benchDiff = measure(50, () => diffSnapshots(base, target));

  const tConn = performance.now();
  await invokeSpritesConnector({ provider: 'github', gateway: 'v2' });
  const connDryRunMs = Math.round((performance.now() - tConn) * 1000) / 1000;

  const http = await measureHttp();
  const mem = process.memoryUsage();

  const report = {
    nodeVersion: process.version,
    syntax,
    hygiene,
    memoryMb: {
      rss: Math.round((mem.rss / 1048576) * 10) / 10,
      heapUsed: Math.round((mem.heapUsed / 1048576) * 10) / 10,
      budgetLimitMb: 256,
      fits256MbContainer: mem.rss / 1048576 < 192,
    },
    benchmarks: {
      planner: benchPlan,
      budgetGuard: benchGuard,
      snapshotDiff: benchDiff,
      connectorDryRunMs: connDryRunMs,
      http,
    },
  };

  if (JSON_OUT) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`SpriteOps Verify & Benchmark (${report.nodeVersion})`);
    if (syntax) console.log(`  Syntax check : ${syntax.checked} .mjs files -> PASS`);
    if (hygiene) console.log(`  Hygiene scan : ${hygiene.scannedFiles} files -> ${hygiene.hits.length} hit(s)`);
    console.log(`  Memory RSS   : ${report.memoryMb.rss} MB (heap ${report.memoryMb.heapUsed} MB) / 256 MB Fly.io cap -> ${report.memoryMb.fits256MbContainer ? 'PASS' : 'WARN'}`);
    console.log(`  planner      : p50=${benchPlan.p50Ms}ms p95=${benchPlan.p95Ms}ms (${benchPlan.iterations} runs)`);
    console.log(`  budgetGuard  : p50=${benchGuard.p50Ms}ms p95=${benchGuard.p95Ms}ms (${benchGuard.iterations} runs)`);
    console.log(`  snapshotDiff : p50=${benchDiff.p50Ms}ms p95=${benchDiff.p95Ms}ms (${benchDiff.iterations} runs)`);
    console.log(`  HTTP /health : p50=${http.healthP50Ms}ms p95=${http.healthP95Ms}ms | RSS=${http.serverRssMb} MB`);
    console.log(`  HTTP /conn   : ${http.connectorInvokeMs}ms (HTTP ${http.connectorStatus}, zeroSecrets=${http.zeroSecrets})`);
  }

  if (hygiene && !hygiene.ok) {
    console.error('Hygiene scan violations:', hygiene.hits);
    process.exitCode = 2;
  }
  if (!report.memoryMb.fits256MbContainer || http.healthStatus !== 'ok' || !http.zeroSecrets) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(`verify-and-bench failed: ${err.message}`);
  process.exitCode = 1;
});
