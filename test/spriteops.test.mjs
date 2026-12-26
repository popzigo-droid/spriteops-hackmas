import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
  createInitialFleetState,
  createSampleSnapshotPair,
} from '../src/constants.mjs';
import { advanceFleetIdle, evaluateBudgetGuard } from '../src/budgetGuard.mjs';
import { calculateFleetPlan, validatePlanConfig } from '../src/planner.mjs';
import {
  captureDirectorySnapshot,
  diffSnapshots,
  maskEnvKeys,
  shouldFailDiff,
} from '../src/snapshotDiff.mjs';
import { createSpriteOpsServer, STRICT_CSP } from '../src/server.mjs';
import {
  buildConnectorGatewayUrl,
  detectSpriteRuntime,
  discoverSpriteConnector,
  invokeSpritesConnector,
  sanitizeConnectorHeaders,
  SPRITES_V1_GATEWAY,
  SPRITES_V2_GATEWAY,
} from '../src/spritesConnector.mjs';

const ROOT_DIR = resolve(import.meta.dirname, '..');
const BIN_PATH = join(ROOT_DIR, 'bin', 'spriteops.mjs');

async function startTestServer() {
  const { server, closeAll } = createSpriteOpsServer();
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return { baseUrl, closeAll };
}

test('1. planner calculates Sprites cost and scale-to-zero savings deterministically', () => {
  const plan = calculateFleetPlan({
    mode: 'sprites',
    instances: 2,
    vcpu: 1,
    ramMb: 512,
    activeHoursPerDay: 2,
    storageGb: 2,
    maxUsd: 20,
    days: 30,
  });
  assert.equal(plan.budget.allowed, true);
  assert.equal(plan.budget.verdict, 'ALLOWED');
  assert.ok(plan.totalEstimatedUsd > 0 && plan.totalEstimatedUsd < 20);
  assert.ok(plan.scaleToZeroSavingsUsd > plan.totalEstimatedUsd);
  assert.ok(plan.savingsPercent > 80);
});

test('2. planner blocks workloads when --max-usd is 0 and gives dry-run advice', () => {
  const plan = calculateFleetPlan({
    mode: 'sprites',
    instances: 1,
    activeHoursPerDay: 1,
    storageGb: 1,
    maxUsd: 0,
  });
  assert.equal(plan.budget.allowed, false);
  assert.equal(plan.budget.verdict, 'BLOCKED_OVER_BUDGET');
  assert.equal(plan.budget.maxSafeInstances, 0);
  assert.match(plan.recommendedAction, /dry-run/i);
});

test('3. planner handles Fly Machines preset and dedicated IPv4 costs', () => {
  const plan = calculateFleetPlan({
    mode: 'machines',
    preset: 'shared-cpu-1x-256mb',
    instances: 2,
    activeHoursPerDay: 24,
    storageGb: 1,
    volumeGb: 2,
    dedicatedIpv4Count: 1,
    maxUsd: 10,
    days: 30,
  });
  assert.equal(plan.presetLabel, 'shared-cpu-1x (256 MB)');
  assert.equal(plan.breakdown.networkUsd, 2);
  assert.ok(plan.breakdown.storageUsd > 0);
  assert.equal(plan.savingsPercent, 0);
  assert.equal(plan.budget.allowed, true);
});

test('4. planner computes safe fleet recommendation when over custom cap', () => {
  const plan = calculateFleetPlan({
    mode: 'sprites',
    instances: 10,
    vcpu: 2,
    ramMb: 2048,
    activeHoursPerDay: 6,
    storageGb: 4,
    maxUsd: 25,
  });
  assert.equal(plan.budget.allowed, false);
  assert.ok(plan.budget.maxSafeInstances < 10);
  assert.ok(plan.budget.maxActiveHoursPerDay < 6);
});

test('5. planner rejects invalid modes, negative numbers, and unknown presets', () => {
  assert.throws(() => validatePlanConfig({ mode: 'invalid' }), RangeError);
  assert.throws(() => validatePlanConfig({ instances: 0 }), RangeError);
  assert.throws(() => validatePlanConfig({ activeHoursPerDay: 25 }), RangeError);
  assert.throws(() => validatePlanConfig({ maxUsd: -1 }), RangeError);
  assert.throws(() => validatePlanConfig({ mode: 'machines', preset: 'ultra-fake' }), RangeError);
});

test('6. maskEnvKeys redacts sensitive names and token-shaped values strictly', () => {
  const rawSecret = ['sk', 'demoSecretValue123456'].join('-');
  const rawToken = ['ghp', 'demoTokenAbCdEf123456'].join('_');
  const masked = maskEnvKeys({
    NODE_ENV: 'production',
    CUSTOM_VAL: rawSecret,
    GITHUB_TOKEN: rawToken,
    DB_URL_PASSWORD: 'correct-horse-battery-staple',
  });
  assert.equal(masked.CUSTOM_VAL.sensitive, true);
  assert.equal(masked.CUSTOM_VAL.valuePreview, '[REDACTED]');
  assert.equal(masked.GITHUB_TOKEN.sensitive, true);
  assert.equal(masked.DB_URL_PASSWORD.sensitive, true);
  assert.equal(masked.NODE_ENV.valuePreview, '[MASKED_HASH_ONLY]');
  const serialized = JSON.stringify(masked);
  assert.ok(!serialized.includes(rawSecret));
  assert.ok(!serialized.includes(rawToken));
  assert.ok(!serialized.includes('correct-horse-battery-staple'));
  assert.ok(!serialized.includes('production'));
});

test('7. diffSnapshots detects drift, risky files, new public ports, and zero secret leaks', () => {
  const { base, target } = createSampleSnapshotPair();
  const diff = diffSnapshots(base, target);
  assert.equal(diff.hasDrift, true);
  assert.equal(diff.severity, 'CRITICAL');
  assert.equal(diff.secretValuesExposed, false);
  assert.ok(diff.driftScore >= 70);
  assert.equal(diff.summary.filesAdded, 1);
  assert.equal(diff.summary.filesModified, 2);
  assert.equal(diff.ports.newPublicPorts.length, 1);
  assert.equal(diff.ports.newPublicPorts[0].port, 9229);
  assert.ok(diff.findings.some((f) => f.code === 'RISKY_FILE_ADDED'));
  assert.ok(diff.findings.some((f) => f.code === 'NEW_PUBLIC_PORT'));
  assert.ok(diff.findings.some((f) => f.code === 'SECRET_ENV_ADDED'));
  const serialized = JSON.stringify(diff);
  assert.ok(!serialized.includes(['sk', 'demo', 'placeholder', '00099'].join('-')));
  assert.ok(!serialized.includes(['flyv1', 'demo', 'redacted', 'target', '0002'].join('_')));
  assert.ok(!serialized.includes(['ghp', 'demoBase00001'].join('_')));
});

test('8. diffSnapshots reports NONE severity when snapshots are identical', () => {
  const { base } = createSampleSnapshotPair();
  const diff = diffSnapshots(base, base);
  assert.equal(diff.hasDrift, false);
  assert.equal(diff.driftScore, 0);
  assert.equal(diff.severity, 'NONE');
  assert.equal(diff.findings.length, 0);
  assert.equal(shouldFailDiff(diff, 'high'), false);
});

test('9. diffSnapshots catches port exposure escalation from internal to public', () => {
  const diff = diffSnapshots(
    { id: 'a', ports: [{ port: 5432, proto: 'tcp', exposure: 'internal' }] },
    { id: 'b', ports: [{ port: 5432, proto: 'tcp', exposure: 'public' }] },
  );
  assert.equal(diff.severity, 'CRITICAL');
  assert.ok(diff.findings.some((f) => f.code === 'PORT_EXPOSURE_ESCALATED'));
  assert.equal(shouldFailDiff(diff, 'critical'), true);
});

test('10. captureDirectorySnapshot hashes real files and detects real edits', () => {
  const dirA = mkdtempSync(join(tmpdir(), 'spriteops-a-'));
  const dirB = mkdtempSync(join(tmpdir(), 'spriteops-b-'));
  try {
    writeFileSync(join(dirA, 'index.mjs'), 'console.log("v1");\n', 'utf8');
    writeFileSync(join(dirB, 'index.mjs'), 'console.log("v2");\n', 'utf8');
    writeFileSync(join(dirB, '.env'), 'SECRET=nope\n', 'utf8');
    const snapA = captureDirectorySnapshot(dirA, { id: 'dir-a' });
    const snapB = captureDirectorySnapshot(dirB, { id: 'dir-b' });
    const diff = diffSnapshots(snapA, snapB);
    assert.equal(diff.summary.filesModified, 1);
    assert.equal(diff.summary.filesAdded, 1);
    assert.equal(diff.severity, 'CRITICAL');
  } finally {
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  }
});

test('11. budgetGuard sleeps idle unprotected instances without mutating input state', () => {
  const fleet = createInitialFleetState();
  const originalStates = fleet.instances.map((i) => i.state);
  const result = evaluateBudgetGuard(fleet, { idleThresholdSeconds: 300, maxUsd: 50 });
  assert.equal(result.hardStop, false);
  assert.equal(result.status, 'SAVED_IDLE');
  assert.equal(result.metrics.actionsTriggered, 2);
  assert.ok(result.metrics.savedHourlyUsd > 0);
  assert.deepEqual(fleet.instances.map((i) => i.state), originalStates);
  const prReviewer = result.nextState.instances.find((i) => i.id === 'spr-pr-reviewer');
  assert.equal(prReviewer.state, 'sleeping');
  assert.equal(prReviewer.lastGuardAction, 'SLEEP_IDLE');
});

test('12. budgetGuard triggers HARD_STOP at maxUsd=0 and protects control-plane instance', () => {
  const fleet = createInitialFleetState();
  const result = evaluateBudgetGuard(fleet, { maxUsd: 0 });
  assert.equal(result.hardStop, true);
  assert.equal(result.status, 'HARD_STOP');
  const protectedInst = result.actions.find((a) => a.id === 'mach-dashboard');
  assert.equal(protectedInst.action, 'ALERT_PROTECTED_INSTANCE');
  assert.equal(protectedInst.nextState, 'awake');
  const unprotectedAwake = result.actions.find((a) => a.id === 'spr-agent-research');
  assert.equal(unprotectedAwake.action, 'STOP_BUDGET_BREACH');
  assert.equal(unprotectedAwake.nextState, 'sleeping');
});

test('13. budgetGuard throttles highest hourly burn instance first', () => {
  const fleet = createInitialFleetState();
  const result = evaluateBudgetGuard(fleet, {
    maxUsd: 500,
    idleThresholdSeconds: 99999,
    maxHourlyUsd: 0.08,
  });
  assert.equal(result.status, 'THROTTLED');
  const highestBurn = result.actions.find((a) => a.id === 'spr-pr-reviewer');
  assert.equal(highestBurn.action, 'THROTTLE_HIGH_BURN');
  assert.ok(result.metrics.hourlyBurnAfterUsd <= 0.08);
});

test('14. advanceFleetIdle increments active idle timers and spent budget deterministically', () => {
  const fleet = createInitialFleetState();
  const next = advanceFleetIdle(fleet, 120);
  assert.ok(next.cycleSpentUsd > fleet.cycleSpentUsd);
  const awakeBefore = fleet.instances.find((i) => i.id === 'spr-agent-research').idleSeconds;
  const awakeAfter = next.instances.find((i) => i.id === 'spr-agent-research').idleSeconds;
  assert.equal(awakeAfter, awakeBefore + 120);
  const stoppedBefore = fleet.instances.find((i) => i.id === 'mach-eval-runner').idleSeconds;
  const stoppedAfter = next.instances.find((i) => i.id === 'mach-eval-runner').idleSeconds;
  assert.equal(stoppedAfter, stoppedBefore);
});

test('15. HTTP server serves GET / with strict CSP and zero inline scripts/styles', async () => {
  const { baseUrl, closeAll } = await startTestServer();
  try {
    const res = await fetch(`${baseUrl}/`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-security-policy'), STRICT_CSP);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('x-frame-options'), 'DENY');
    const html = await res.text();
    assert.ok(html.includes('SpriteOps'));
    assert.ok(!/<script(?![^>]*\bsrc=)/i.test(html), 'inline <script> is forbidden');
    assert.ok(!/<style\b/i.test(html), 'inline <style> is forbidden');
    assert.ok(!/\bstyle\s*=/i.test(html), 'inline style attributes are forbidden');
  } finally {
    await closeAll();
  }
});

test('16. HTTP server exposes /api/health, /api/fleet, and /api/snapshots/diff', async () => {
  const { baseUrl, closeAll } = await startTestServer();
  try {
    const health = await (await fetch(`${baseUrl}/api/health`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.service, 'spriteops');
    assert.equal(health.version, '1.0.0');

    const fleet = await (await fetch(`${baseUrl}/api/fleet`)).json();
    assert.equal(fleet.summary.totalInstances, 6);
    assert.ok(Array.isArray(fleet.instances));

    const diff = await (await fetch(`${baseUrl}/api/snapshots/diff`)).json();
    assert.equal(diff.secretValuesExposed, false);
    assert.equal(diff.severity, 'CRITICAL');
  } finally {
    await closeAll();
  }
});

test('17. HTTP server handles POST /api/plan, /api/guard/evaluate, and /api/guard/reset', async () => {
  const { baseUrl, closeAll } = await startTestServer();
  try {
    const planRes = await fetch(`${baseUrl}/api/plan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'sprites', instances: 2, activeHoursPerDay: 2, maxUsd: 0 }),
    });
    assert.equal(planRes.status, 200);
    const plan = await planRes.json();
    assert.equal(plan.budget.verdict, 'BLOCKED_OVER_BUDGET');

    const guardRes = await fetch(`${baseUrl}/api/guard/evaluate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ maxUsd: 5, apply: true }),
    });
    assert.equal(guardRes.status, 200);
    const guardData = await guardRes.json();
    assert.equal(guardData.result.metrics.actionsTriggered, 2);
    assert.equal(guardData.fleet.summary.activeCount, 2);

    const resetRes = await fetch(`${baseUrl}/api/guard/reset`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    const resetData = await resetRes.json();
    assert.equal(resetData.summary.activeCount, 4);
  } finally {
    await closeAll();
  }
});

test('18. HTTP SSE endpoint /api/stream streams initial fleet and snapshot events', async () => {
  const { baseUrl, closeAll } = await startTestServer();
  const controller = new AbortController();
  try {
    const res = await fetch(`${baseUrl}/api/stream`, { signal: controller.signal });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    while (!buffer.includes('event: snapshot')) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
    }
    assert.ok(buffer.includes('event: fleet'));
    assert.ok(buffer.includes('event: snapshot'));
    controller.abort();
  } finally {
    controller.abort();
    await closeAll();
  }
});

test('19. HTTP server rejects unsupported content-type, invalid JSON, and path traversal', async () => {
  const { baseUrl, closeAll } = await startTestServer();
  try {
    const badCt = await fetch(`${baseUrl}/api/plan`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: 'hello',
    });
    assert.equal(badCt.status, 415);

    const badJson = await fetch(`${baseUrl}/api/plan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{invalid',
    });
    assert.equal(badJson.status, 400);

    const traversal = await fetch(`${baseUrl}/../package.json`);
    assert.equal(traversal.status, 404);
  } finally {
    await closeAll();
  }
});

test('20. CLI supports init, plan --strict, snapshot-diff --fail-on, and budget-guard --json', () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'spriteops-cli-'));
  try {
    const initOut = execFileSync(process.execPath, [BIN_PATH, 'init', '--dir', tempDir], {
      encoding: 'utf8',
    });
    assert.match(initOut, /Initialized SpriteOps/);

    let planExit = 0;
    try {
      execFileSync(
        process.execPath,
        [BIN_PATH, 'plan', '--mode', 'sprites', '--instances', '1', '--active-hours', '1', '--max-usd', '0', '--strict'],
        { encoding: 'utf8' },
      );
    } catch (err) {
      planExit = err.status;
    }
    assert.equal(planExit, 3);

    let diffExit = 0;
    try {
      execFileSync(
        process.execPath,
        [
          BIN_PATH,
          'snapshot-diff',
          '--base',
          join(tempDir, 'snapshot-base.json'),
          '--target',
          join(tempDir, 'snapshot-target.json'),
          '--fail-on',
          'high',
        ],
        { encoding: 'utf8' },
      );
    } catch (err) {
      diffExit = err.status;
    }
    assert.equal(diffExit, 2);

    const guardJson = JSON.parse(
      execFileSync(process.execPath, [BIN_PATH, 'budget-guard', '--max-usd', '5', '--json'], {
        encoding: 'utf8',
      }),
    );
    assert.equal(guardJson.status, 'SAVED_IDLE');
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('21. package.json has zero runtime or dev npm dependencies', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT_DIR, 'package.json'), 'utf8'));
  assert.equal(pkg.license, 'MIT');
  assert.equal(Object.keys(pkg.dependencies ?? {}).length, 0);
  assert.equal(Object.keys(pkg.devDependencies ?? {}).length, 0);
  assert.equal(Object.keys(pkg.optionalDependencies ?? {}).length, 0);
});

test('22. Law #9 zero-leak & static DOM safety scan across repository files', () => {
  const scanDirs = ['bin', 'src', 'public'];
  const forbidden = [
    new RegExp(['[A-Z]:', '\\\\Users\\\\'].join(''), 'i'),
    new RegExp(['192', '\\.168\\.'].join('')),
    new RegExp(['EMA_', 'CORE'].join(''), 'i'),
    new RegExp(['EMA_', 'TREZOR'].join(''), 'i'),
    new RegExp(['EMA_', 'FORGE'].join(''), 'i'),
    /\binnerHTML\b/,
    /\bouterHTML\b/,
    /\binsertAdjacentHTML\b/,
    /\bdocument\.write\b/,
    /\beval\s*\(/,
    /new\s+Function\b/,
  ];

  const checkedFiles = [];
  for (const dir of scanDirs) {
    const fullDir = join(ROOT_DIR, dir);
    for (const file of readdirSync(fullDir)) {
      const fullPath = join(fullDir, file);
      checkedFiles.push(fullPath);
      const content = readFileSync(fullPath, 'utf8');
      for (const re of forbidden) {
        assert.ok(!re.test(content), `Forbidden pattern ${re} matched in ${dir}/${file}`);
      }
    }
  }
  assert.ok(checkedFiles.length >= 8);
});

test('23. buildConnectorGatewayUrl constructs v1/v2 URLs and blocks traversal/SSRF', () => {
  assert.equal(
    buildConnectorGatewayUrl({ provider: 'github', path: 'user/repos', gateway: 'v1' }),
    `${SPRITES_V1_GATEWAY}/github/user/repos`,
  );
  assert.equal(
    buildConnectorGatewayUrl({
      provider: 'box',
      connectionId: 'conn_main',
      path: 'folders/0/items',
      gateway: 'v2',
    }),
    `${SPRITES_V2_GATEWAY}/box/conn_main/folders/0/items`,
  );
  assert.throws(() => buildConnectorGatewayUrl({ provider: 'github', path: '../secrets' }), RangeError);
  assert.throws(
    () => buildConnectorGatewayUrl({ provider: 'github', path: 'https://evil.example/steal' }),
    RangeError,
  );
});

test('24. sanitizeConnectorHeaders strips raw credentials so Sprites hold zero secrets', () => {
  const { clean, stripped } = sanitizeConnectorHeaders({
    Authorization: 'Bearer secret-token',
    'X-Api-Key': 'sk-test-123',
    Cookie: 'session=abc',
    'X-Trace-Id': 'trace-001',
  });
  assert.deepEqual(clean, { 'X-Trace-Id': 'trace-001' });
  assert.equal(stripped.length, 3);
});

test('25. invokeSpritesConnector supports dry-run and live gateway fetch without auth leakage', async () => {
  const dry = await invokeSpritesConnector({
    provider: 'github',
    gateway: 'v2',
    headers: { Authorization: 'Bearer should-be-stripped' },
  });
  assert.equal(dry.ok, true);
  assert.equal(dry.mode, 'dry-run');
  assert.equal(dry.zeroSecretsInContainer, true);
  assert.equal(dry.gatewayUrl, 'http://sprite.internal/v1/gateway/github/user/repos');
  assert.deepEqual(dry.strippedSecretHeaders, ['Authorization']);

  let capturedUrl = null;
  let capturedHeaders = null;
  const live = await invokeSpritesConnector({
    provider: 'slack',
    connectionId: 'ops-bot',
    path: 'chat.postMessage',
    gateway: 'v2',
    live: true,
    body: { channel: '#alerts', text: 'Budget guard OK' },
    headers: { Authorization: 'Bearer leaked-if-sent' },
    fetchImpl: async (url, init) => {
      capturedUrl = url;
      capturedHeaders = init.headers;
      return new Response(JSON.stringify({ ok: true, ts: '1735150000.0001' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  assert.equal(live.ok, true);
  assert.equal(live.mode, 'live-gateway');
  assert.equal(capturedUrl, 'http://sprite.internal/v1/gateway/slack/ops-bot/chat.postMessage');
  assert.equal(capturedHeaders.Authorization, undefined);
  assert.equal(capturedHeaders['Sprites-Api-Version'], '2026-12-01');
});

test('26. detectSpriteRuntime detects fly-sprite vs local-dry-run cleanly', () => {
  const local = detectSpriteRuntime({});
  assert.equal(local.environment, 'local-dry-run');
  assert.equal(local.recommendedGateway, 'v1');

  const sprite = detectSpriteRuntime({ SPRITE_NAME: 'agent-ops-1', SPRITES_API_VERSION: '2026-12-01' });
  assert.equal(sprite.environment, 'fly-sprite');
  assert.equal(sprite.insideSprite, true);
  assert.equal(sprite.recommendedGateway, 'v2');
});

test('27. HTTP server exposes GET /api/connectors and POST /api/connector/invoke', async () => {
  const { server, closeAll } = createSpriteOpsServer({
    connectorFetchImpl: async () =>
      new Response(JSON.stringify({ entries: [{ id: '1', name: 'snap.json' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  });
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    const listRes = await fetch(`${baseUrl}/api/connectors`);
    assert.equal(listRes.status, 200);
    const listJson = await listRes.json();
    assert.ok(listJson.presets.github);
    assert.ok(listJson.presets.box);

    const invokeRes = await fetch(`${baseUrl}/api/connector/invoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'box', gateway: 'v2', live: true }),
    });
    assert.equal(invokeRes.status, 200);
    const invokeJson = await invokeRes.json();
    assert.equal(invokeJson.result.mode, 'live-gateway');
    assert.equal(invokeJson.result.zeroSecretsInContainer, true);
  } finally {
    await closeAll();
  }
});

test('28. CLI supports connector subcommand in JSON mode', () => {
  const connJson = JSON.parse(
    execFileSync(
      process.execPath,
      [BIN_PATH, 'connector', '--provider', 'github', '--gateway', 'v2', '--json'],
      { encoding: 'utf8' },
    ),
  );
  assert.equal(connJson.ok, true);
  assert.equal(connJson.gatewayUrl, 'http://sprite.internal/v1/gateway/github/user/repos');
  assert.equal(connJson.zeroSecretsInContainer, true);
});

test('29. buildConnectorGatewayUrl blocks encoded traversal, backslash, query, fragment, and untrusted hosts', () => {
  assert.throws(
    () => buildConnectorGatewayUrl({ provider: 'github', path: '%2e%2e/secrets' }),
    RangeError,
  );
  assert.throws(
    () => buildConnectorGatewayUrl({ provider: 'github', path: 'repos/a\\b' }),
    RangeError,
  );
  assert.throws(
    () => buildConnectorGatewayUrl({ provider: 'github', path: 'user/repos?token=leak' }),
    RangeError,
  );
  assert.throws(
    () => buildConnectorGatewayUrl({ provider: 'github', path: 'user/repos#frag' }),
    RangeError,
  );
  assert.throws(
    () =>
      buildConnectorGatewayUrl({
        provider: 'github',
        path: 'user/repos',
        gatewayBaseUrl: 'http://169.254.169.254/latest/meta-data',
      }),
    RangeError,
  );
  assert.equal(
    buildConnectorGatewayUrl({
      provider: 'github',
      path: 'user/repos',
      gatewayBaseUrl: 'http://127.0.0.1:9999/v1/gateway',
    }),
    'http://127.0.0.1:9999/v1/gateway/github/user/repos',
  );
});

test('30. discoverSpriteConnector parses sprite-env JSON output and gracefully falls back on ENOENT', async () => {
  const found = await discoverSpriteConnector('github', {
    execFileImpl: async (cmd, args) => {
      assert.equal(cmd, 'sprite-env');
      assert.deepEqual(args, ['connectors', 'find', 'github']);
      return { stdout: JSON.stringify({ status: 'connected', provider: 'github', connection_id: 'gh-org-1' }) };
    },
  });
  assert.equal(found.ok, true);
  assert.equal(found.status, 'connected');
  assert.equal(found.details.connection_id, 'gh-org-1');

  const missing = await discoverSpriteConnector('slack', {
    execFileImpl: async () => {
      const err = new Error('not found');
      err.code = 'ENOENT';
      throw err;
    },
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.status, 'unavailable_outside_sprite');
  await assert.rejects(() => discoverSpriteConnector('../evil'), RangeError);
});

test('31. server inherits SPRITEOPS_CONNECTOR_LIVE=1 when body.live is omitted (regression test)', async () => {
  let calledUrl = null;
  const { server, closeAll } = createSpriteOpsServer({
    env: { SPRITEOPS_CONNECTOR_LIVE: '1', SPRITE_NAME: 'agent-live-1' },
    connectorFetchImpl: async (url) => {
      calledUrl = url;
      return new Response(JSON.stringify({ ok: true, live: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    const connMeta = await (await fetch(`${baseUrl}/api/connectors`)).json();
    assert.equal(connMeta.liveByDefault, true);
    assert.equal(connMeta.runtime.environment, 'fly-sprite');

    const res = await fetch(`${baseUrl}/api/connector/invoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'github', connectionId: 'conn-1', gateway: 'v2' }),
    });
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.result.mode, 'live-gateway');
    assert.equal(calledUrl, 'http://sprite.internal/v1/gateway/github/conn-1/user/repos');

    const dryOverride = await fetch(`${baseUrl}/api/connector/invoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'github', gateway: 'v2', live: false }),
    });
    const dryJson = await dryOverride.json();
    assert.equal(dryJson.result.mode, 'dry-run');
  } finally {
    await closeAll();
  }
});

test('32. server applies SPRITEOPS_MAX_USD and SPRITEOPS_IDLE_THRESHOLD_SEC from env and exposes them in /api/health', async () => {
  const { server, closeAll } = createSpriteOpsServer({
    env: { SPRITEOPS_MAX_USD: '0', SPRITEOPS_IDLE_THRESHOLD_SEC: '120' },
  });
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    const health = await (await fetch(`${baseUrl}/api/health`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.policyMaxUsd, 0);
    assert.equal(health.idleThresholdSeconds, 120);
    assert.ok(typeof health.memoryRssMb === 'number' && health.memoryRssMb > 0 && health.memoryRssMb < 256);

    const fleet = await (await fetch(`${baseUrl}/api/fleet`)).json();
    assert.equal(fleet.policy.maxUsd, 0);
    assert.equal(fleet.lastGuard.status, 'HARD_STOP');

    await fetch(`${baseUrl}/api/guard/reset`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    const afterReset = await (await fetch(`${baseUrl}/api/fleet`)).json();
    assert.equal(afterReset.policy.maxUsd, 0);
    assert.equal(afterReset.policy.idleThresholdSeconds, 120);
  } finally {
    await closeAll();
  }
});

test('33. HTTP server enforces 400 validation, 405 method check, 413 payload limit, and /api/connectors/discover', async () => {
  const { server, closeAll } = createSpriteOpsServer({
    discoverExecImpl: async () => ({ stdout: JSON.stringify({ status: 'available', provider: 'box' }) }),
  });
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    const badGuard = await fetch(`${baseUrl}/api/guard/evaluate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ maxUsd: -5 }),
    });
    assert.equal(badGuard.status, 400);

    const badTick = await fetch(`${baseUrl}/api/fleet/tick`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deltaSeconds: 0 }),
    });
    assert.equal(badTick.status, 400);

    const wrongMethod = await fetch(`${baseUrl}/api/health`, { method: 'DELETE' });
    assert.equal(wrongMethod.status, 405);

    const unknownApi = await fetch(`${baseUrl}/api/does-not-exist`);
    assert.equal(unknownApi.status, 404);

    const hugeBody = await fetch(`${baseUrl}/api/plan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pad: 'x'.repeat(40000) }),
    });
    assert.equal(hugeBody.status, 413);

    const discover = await (await fetch(`${baseUrl}/api/connectors/discover?service=box`)).json();
    assert.equal(discover.ok, true);
    assert.equal(discover.status, 'available');
  } finally {
    await closeAll();
  }
});

test('34. diffSnapshots catches nested risky dirs (.ssh, .aws) and shouldFailDiff rejects unknown severity', () => {
  const diff = diffSnapshots(
    { id: 'base', files: {} },
    {
      id: 'target',
      files: {
        '.ssh/id_ed25519': '1111',
        'home/agent/.aws/credentials': '2222',
      },
    },
  );
  assert.equal(diff.severity, 'CRITICAL');
  assert.equal(diff.findings.filter((f) => f.code === 'RISKY_FILE_ADDED').length, 2);
  assert.equal(shouldFailDiff(diff, 'critical'), true);
  assert.throws(() => shouldFailDiff(diff, 'bogus'), RangeError);
});

test('35. Fly.io deployment config (fly.toml, Dockerfile, .dockerignore) fits 256MB shared-cpu-1x scale-to-zero profile', () => {
  const flyToml = readFileSync(join(ROOT_DIR, 'fly.toml'), 'utf8');
  assert.match(flyToml, /auto_stop_machines\s*=\s*"stop"/);
  assert.match(flyToml, /min_machines_running\s*=\s*0/);
  assert.match(flyToml, /cpu_kind\s*=\s*"shared"/);
  assert.match(flyToml, /cpus\s*=\s*1/);
  assert.match(flyToml, /memory\s*=\s*"256mb"/);
  assert.match(flyToml, /path\s*=\s*"\/api\/health"/);
  assert.match(flyToml, /internal_port\s*=\s*8080/);

  const dockerfile = readFileSync(join(ROOT_DIR, 'Dockerfile'), 'utf8');
  assert.match(dockerfile, /FROM\s+node:22-alpine/);
  assert.match(dockerfile, /--max-old-space-size=192/);
  assert.match(dockerfile, /USER\s+node/);
  assert.match(dockerfile, /HEALTHCHECK/);

  const dockerignore = readFileSync(join(ROOT_DIR, '.dockerignore'), 'utf8');
  assert.match(dockerignore, /\.env/);
  assert.match(dockerignore, /\*\.zip/);
});

test('36. Full-repository Law #9 leak & secret scan across all code, docs, scripts, and configs', () => {
  const targets = [
    ...readdirSync(join(ROOT_DIR, 'bin')).map((f) => join(ROOT_DIR, 'bin', f)),
    ...readdirSync(join(ROOT_DIR, 'src')).map((f) => join(ROOT_DIR, 'src', f)),
    ...readdirSync(join(ROOT_DIR, 'public')).map((f) => join(ROOT_DIR, 'public', f)),
    ...readdirSync(join(ROOT_DIR, 'scripts')).map((f) => join(ROOT_DIR, 'scripts', f)),
    join(ROOT_DIR, 'Dockerfile'),
    join(ROOT_DIR, 'fly.toml'),
    join(ROOT_DIR, 'package.json'),
    join(ROOT_DIR, 'README.md'),
    join(ROOT_DIR, 'HACKMAS_SUBMISSION_GUIDE.md'),
  ];
  const forbidden = [
    /[A-Z]:\\Users\\/i,
    /\b192\.168\.\d+\.\d+\b/,
    /\bPRIVATE_(?:VAULT|SECRETS|INTERNAL)\b/i,
    /\bprivate_local_user\b/i,
    /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
    /\bsk-[A-Za-z0-9]{20,}\b/,
    /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
    /\bxox[baprs]-[A-Za-z0-9-]{20,}\b/,
    /\bAKIA[0-9A-Z]{16}\b/,
  ];
  for (const file of targets) {
    const text = readFileSync(file, 'utf8');
    for (const re of forbidden) {
      assert.ok(!re.test(text), `Leak pattern ${re} matched in ${file}`);
    }
  }
  assert.ok(targets.length >= 16);
});

test('37. CLI supports connector --discover --json cleanly outside Sprite', () => {
  const discoveryJson = JSON.parse(
    execFileSync(
      process.execPath,
      [BIN_PATH, 'connector', '--provider', 'github', '--discover', '--json'],
      { encoding: 'utf8' },
    ),
  );
  assert.equal(discoveryJson.service, 'github');
  assert.ok(
    discoveryJson.status === 'unavailable_outside_sprite' ||
      discoveryJson.status === 'connected' ||
      discoveryJson.status === 'available' ||
      discoveryJson.status === 'restricted',
  );
});

test('38. budgetGuard handles $0.00 maxUsd cleanly when fleet is already asleep', () => {
  const fleet = createInitialFleetState();
  fleet.cycleSpentUsd = 0;
  fleet.instances = fleet.instances.map((i) => ({ ...i, state: i.kind === 'machine' ? 'stopped' : 'sleeping' }));
  const result = evaluateBudgetGuard(fleet, { maxUsd: 0 });
  assert.equal(result.hardStop, false);
  assert.equal(result.status, 'OK');
  assert.equal(result.metrics.actionsTriggered, 0);
  assert.equal(result.metrics.hourlyBurnAfterUsd, 0);
});
