#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  createInitialFleetState,
  createSampleSnapshotPair,
  DEFAULT_POLICY,
  VERSION,
} from '../src/constants.mjs';
import { evaluateBudgetGuard, formatGuardText } from '../src/budgetGuard.mjs';
import { calculateFleetPlan, formatPlanText } from '../src/planner.mjs';
import {
  diffSnapshots,
  formatDiffText,
  loadSnapshot,
  shouldFailDiff,
} from '../src/snapshotDiff.mjs';
import { createSpriteOpsServer } from '../src/server.mjs';
import {
  discoverSpriteConnector,
  formatConnectorText,
  invokeSpritesConnector,
} from '../src/spritesConnector.mjs';

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      if (eq !== -1) {
        flags[token.slice(2, eq)] = token.slice(eq + 1);
      } else {
        const key = token.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positionals.push(token);
    }
  }
  return { command: positionals[0] ?? 'help', positionals: positionals.slice(1), flags };
}

function printHelp() {
  console.log(`SpriteOps v${VERSION} — Zero-dependency Fly.io Sprites & micro-VM fleet supervisor

Usage:
  spriteops init [--dir <path>] [--force]
  spriteops plan [--mode sprites|machines] [--preset <name>] [--instances <n>]
                 [--vcpu <n>] [--ram-mb <n>] [--active-hours <h>] [--storage-gb <gb>]
                 [--volume-gb <gb>] [--max-usd <usd>] [--days <d>] [--json]
  spriteops status [--fleet <file.json>] [--json]
  spriteops snapshot-diff (--demo | --base <path> --target <path>) [--fail-on low|medium|high|critical] [--json]
  spriteops budget-guard [--fleet <file.json>] [--max-usd <usd>] [--max-hourly-usd <usd>]
                         [--idle-sec <sec>] [--strict] [--json]
  spriteops connector [--provider github|slack|box|openrouter|custom]
                      [--connection-id <id>] [--path <api/path>]
                      [--gateway v1|v2] [--method GET|POST] [--live] [--discover] [--json]
  spriteops serve [--host 127.0.0.1] [--port 4180]  (falls back to $PORT)
  spriteops demo  [--host 127.0.0.1] [--port 4180]
`);
}

function loadFleet(fleetPath) {
  if (!fleetPath) return createInitialFleetState();
  return JSON.parse(readFileSync(resolve(fleetPath), 'utf8'));
}

async function runServe(flags) {
  const host = typeof flags.host === 'string' ? flags.host : '127.0.0.1';
  const rawPort = flags.port !== undefined ? flags.port : process.env.PORT ?? 4180;
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new RangeError(`Invalid port "${rawPort}".`);
  }
  const { server, closeAll } = createSpriteOpsServer();
  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(port, host, () => resolveListen());
  });
  const addr = server.address();
  const displayPort = typeof addr === 'object' && addr ? addr.port : port;
  const mode = process.env.FLY_API_TOKEN ? 'token-present-readonly' : 'dry-run';
  console.log(`SpriteOps v${VERSION} dashboard listening on http://${host}:${displayPort} (${mode})`);

  const shutdown = async () => {
    await closeAll();
    process.exit(0);
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

async function main() {
  const { command, flags } = parseArgs(process.argv.slice(2));

  switch (command) {
    case 'help':
    case '--help':
    case '-h':
      printHelp();
      return;

    case 'version':
    case '--version':
      console.log(VERSION);
      return;

    case 'init': {
      const targetDir = resolve(typeof flags.dir === 'string' ? flags.dir : '.');
      const force = Boolean(flags.force);
      mkdirSync(targetDir, { recursive: true });
      const configPath = join(targetDir, 'spriteops.config.json');
      const basePath = join(targetDir, 'snapshot-base.json');
      const targetPath = join(targetDir, 'snapshot-target.json');
      if (!force && existsSync(configPath)) {
        throw new Error(`${configPath} already exists (pass --force to overwrite).`);
      }
      const pair = createSampleSnapshotPair();
      const config = {
        version: VERSION,
        mode: 'dry-run',
        policy: DEFAULT_POLICY,
        fleet: createInitialFleetState(),
      };
      writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
      writeFileSync(basePath, `${JSON.stringify(pair.base, null, 2)}\n`, 'utf8');
      writeFileSync(targetPath, `${JSON.stringify(pair.target, null, 2)}\n`, 'utf8');
      console.log(`Initialized SpriteOps workspace in ${targetDir}`);
      return;
    }

    case 'plan': {
      const plan = calculateFleetPlan({
        mode: flags.mode,
        preset: flags.preset,
        instances: flags.instances,
        vcpu: flags.vcpu,
        ramMb: flags['ram-mb'],
        activeHoursPerDay: flags['active-hours'],
        storageGb: flags['storage-gb'],
        volumeGb: flags['volume-gb'],
        dedicatedIpv4Count: flags['dedicated-ipv4'],
        maxUsd: flags['max-usd'],
        days: flags.days,
      });
      if (flags.json) {
        console.log(JSON.stringify(plan, null, 2));
      } else {
        console.log(formatPlanText(plan));
      }
      if (!plan.budget.allowed && flags.strict) {
        process.exitCode = 3;
      }
      return;
    }

    case 'status': {
      const fleet = loadFleet(typeof flags.fleet === 'string' ? flags.fleet : null);
      const tokenConfigured = Boolean(process.env.FLY_API_TOKEN);
      const status = {
        version: VERSION,
        mode: tokenConfigured ? 'token-present-readonly' : 'dry-run',
        flyTokenConfigured: tokenConfigured,
        cycleSpentUsd: fleet.cycleSpentUsd,
        maxUsd: fleet.policy?.maxUsd ?? DEFAULT_POLICY.maxUsd,
        totalInstances: fleet.instances.length,
        activeInstances: fleet.instances.filter((i) => i.state === 'awake' || i.state === 'running').length,
        instances: fleet.instances.map((i) => ({
          id: i.id,
          name: i.name,
          kind: i.kind,
          state: i.state,
          idleSeconds: i.idleSeconds,
          connector: i.connector,
        })),
      };
      if (flags.json) {
        console.log(JSON.stringify(status, null, 2));
      } else {
        console.log(
          `SpriteOps v${VERSION} | Mode: ${status.mode} | Active: ${status.activeInstances}/${status.totalInstances} | Spend: $${status.cycleSpentUsd.toFixed(2)} / $${status.maxUsd.toFixed(2)}`,
        );
        for (const inst of status.instances) {
          console.log(
            `  - ${inst.name.padEnd(16)} ${inst.kind.padEnd(8)} ${inst.state.padEnd(9)} idle=${String(inst.idleSeconds).padStart(4)}s connector=${inst.connector}`,
          );
        }
      }
      return;
    }

    case 'snapshot-diff': {
      let baseSnap;
      let targetSnap;
      if (flags.demo || (!flags.base && !flags.target)) {
        const pair = createSampleSnapshotPair();
        baseSnap = pair.base;
        targetSnap = pair.target;
      } else {
        if (typeof flags.base !== 'string' || typeof flags.target !== 'string') {
          throw new Error('Provide both --base <path> and --target <path>, or pass --demo.');
        }
        baseSnap = loadSnapshot(resolve(flags.base));
        targetSnap = loadSnapshot(resolve(flags.target));
      }
      const diff = diffSnapshots(baseSnap, targetSnap);
      if (flags.json) {
        console.log(JSON.stringify(diff, null, 2));
      } else {
        console.log(formatDiffText(diff));
      }
      if (flags['fail-on'] && shouldFailDiff(diff, flags['fail-on'])) {
        process.exitCode = 2;
      }
      return;
    }

    case 'budget-guard': {
      const fleet = loadFleet(typeof flags.fleet === 'string' ? flags.fleet : null);
      const overrides = {};
      if (flags['max-usd'] !== undefined) overrides.maxUsd = Number(flags['max-usd']);
      if (flags['max-hourly-usd'] !== undefined) overrides.maxHourlyUsd = Number(flags['max-hourly-usd']);
      if (flags['idle-sec'] !== undefined) overrides.idleThresholdSeconds = Number(flags['idle-sec']);
      const result = evaluateBudgetGuard(fleet, overrides);
      if (flags.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(formatGuardText(result));
      }
      if (flags.strict && result.hardStop) {
        process.exitCode = 3;
      }
      return;
    }

    case 'connector': {
      const provider = typeof flags.provider === 'string' ? flags.provider : 'github';
      if (flags.discover) {
        const discovery = await discoverSpriteConnector(provider);
        if (flags.json) {
          console.log(JSON.stringify(discovery, null, 2));
        } else {
          console.log(
            `SpriteOps Connector Discovery [${discovery.status}] service=${discovery.service} source=${discovery.source}${discovery.message ? ` — ${discovery.message}` : ''}`,
          );
        }
        return;
      }
      const result = await invokeSpritesConnector({
        provider,
        connectionId: typeof flags['connection-id'] === 'string' ? flags['connection-id'] : '',
        path: typeof flags.path === 'string' ? flags.path : '',
        gateway: typeof flags.gateway === 'string' ? flags.gateway : undefined,
        method: typeof flags.method === 'string' ? flags.method : undefined,
        live: flags.live ? true : undefined,
      });
      if (flags.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(formatConnectorText(result));
      }
      if (!result.ok) {
        process.exitCode = 4;
      }
      return;
    }

    case 'serve':
    case 'demo':
      await runServe(flags);
      return;

    default:
      console.error(`Unknown command: ${command}`);
      printHelp();
      process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(`SpriteOps error: ${err.message}`);
  process.exitCode = 1;
});
