/**
 * Shared constants, reference public pricing tables (Dec 2026 estimates),
 * secret detection patterns, and deterministic demo data for SpriteOps.
 */

export const VERSION = '1.0.0';
export const APP_NAME = 'spriteops';
export const HOURS_PER_MONTH = 730;
export const DAYS_PER_MONTH = 30;

/**
 * Reference public pricing estimates (USD). Always confirm current rates in your
 * Fly.io billing dashboard before running production workloads.
 */
export const SPRITES_RATES = Object.freeze({
  cpuPerHourUsd: 0.0385,
  ramGbPerHourUsd: 0.021875,
  hotStorageGbMonthUsd: 0.5,
  coldStorageGbMonthUsd: 0.02,
});

export const MACHINES_PRESETS = Object.freeze({
  'shared-cpu-1x-256mb': Object.freeze({
    label: 'shared-cpu-1x (256 MB)',
    vcpu: 1,
    ramMb: 256,
    hourlyUsd: 0.003,
  }),
  'shared-cpu-1x-512mb': Object.freeze({
    label: 'shared-cpu-1x (512 MB)',
    vcpu: 1,
    ramMb: 512,
    hourlyUsd: 0.0052,
  }),
  'shared-cpu-1x-1024mb': Object.freeze({
    label: 'shared-cpu-1x (1024 MB)',
    vcpu: 1,
    ramMb: 1024,
    hourlyUsd: 0.0082,
  }),
  'shared-cpu-2x-2048mb': Object.freeze({
    label: 'shared-cpu-2x (2048 MB)',
    vcpu: 2,
    ramMb: 2048,
    hourlyUsd: 0.0164,
  }),
  'performance-1x-2048mb': Object.freeze({
    label: 'performance-1x (2048 MB)',
    vcpu: 1,
    ramMb: 2048,
    hourlyUsd: 0.043,
  }),
});

export const MACHINES_STORAGE_RATES = Object.freeze({
  stoppedRootfsGbMonthUsd: 0.15,
  volumeGbMonthUsd: 0.15,
  dedicatedIpv4MonthUsd: 2.0,
});

export const SENSITIVE_KEY_PATTERN =
  /(secret|token|key|pass|pwd|credential|auth|cert|private|cookie|dsn|database_url|connection_string|webhook|signing|api[_-]?key|bearer)/i;

export const SENSITIVE_VALUE_PATTERNS = Object.freeze([
  /^sk-[a-z0-9_-]{12,}$/i,
  /^gh[pousr]_[a-z0-9]{12,}$/i,
  /^fly[a-z0-9_-]*_[a-z0-9_-]{10,}$/i,
  /^xox[baprs]-[a-z0-9-]{10,}$/i,
  /^eyJ[a-zA-Z0-9_-]{8,}\.[a-zA-Z0-9_-]{8,}\./,
  /^AKIA[0-9A-Z]{16}$/,
  /^-----BEGIN [A-Z ]*PRIVATE KEY-----/,
]);

export const RISKY_PATH_PATTERN =
  /(^|\/)(\.env(\..+)?|id_rsa|id_ed25519|authorized_keys|shadow|passwd|sudoers|secrets?\.(json|ya?ml|toml))$/i;

export const RISKY_DIR_PATTERN = /(^|\/)(\.ssh|\.aws|\.gnupg|etc\/sudoers\.d)(\/|$)/i;

export const DEFAULT_POLICY = Object.freeze({
  maxUsd: 5.0,
  maxHourlyUsd: 0.12,
  idleThresholdSeconds: 300,
  softLimitRatio: 0.8,
  remainingDaysInCycle: 18,
});

export function createInitialFleetState() {
  return {
    generatedAt: '2026-12-25T18:00:00.000Z',
    mode: 'dry-run',
    cycleSpentUsd: 1.42,
    policy: { ...DEFAULT_POLICY },
    instances: [
      {
        id: 'spr-agent-research',
        name: 'agent-research',
        kind: 'sprite',
        region: 'iad',
        state: 'awake',
        vcpu: 1,
        ramMb: 512,
        idleSeconds: 42,
        storageGb: 2,
        connector: 'github',
        protected: false,
        snapshotId: 'snap-2026-12-25-b',
      },
      {
        id: 'spr-pr-reviewer',
        name: 'pr-reviewer',
        kind: 'sprite',
        region: 'fra',
        state: 'awake',
        vcpu: 1,
        ramMb: 1024,
        idleSeconds: 485,
        storageGb: 4,
        connector: 'github',
        protected: false,
        snapshotId: 'snap-2026-12-25-b',
      },
      {
        id: 'spr-doc-indexer',
        name: 'doc-indexer',
        kind: 'sprite',
        region: 'iad',
        state: 'awake',
        vcpu: 1,
        ramMb: 512,
        idleSeconds: 710,
        storageGb: 3,
        connector: 'box',
        protected: false,
        snapshotId: 'snap-2026-12-25-a',
      },
      {
        id: 'spr-slack-triage',
        name: 'slack-triage',
        kind: 'sprite',
        region: 'lhr',
        state: 'sleeping',
        vcpu: 1,
        ramMb: 256,
        idleSeconds: 2640,
        storageGb: 1.5,
        connector: 'slack',
        protected: false,
        snapshotId: 'snap-2026-12-25-a',
      },
      {
        id: 'mach-dashboard',
        name: 'spriteops-web',
        kind: 'machine',
        preset: 'shared-cpu-1x-256mb',
        region: 'iad',
        state: 'awake',
        vcpu: 1,
        ramMb: 256,
        idleSeconds: 18,
        storageGb: 1,
        connector: 'none',
        protected: true,
        snapshotId: 'snap-2026-12-25-b',
      },
      {
        id: 'mach-eval-runner',
        name: 'eval-runner',
        kind: 'machine',
        preset: 'shared-cpu-1x-512mb',
        region: 'fra',
        state: 'stopped',
        vcpu: 1,
        ramMb: 512,
        idleSeconds: 5120,
        storageGb: 2,
        connector: 'postgres-ro',
        protected: false,
        snapshotId: 'snap-2026-12-25-a',
      },
    ],
  };
}

export function createSampleSnapshotPair() {
  const base = {
    id: 'snap-2026-12-25-a',
    capturedAt: '2026-12-25T16:30:00.000Z',
    sprite: 'pr-reviewer',
    files: {
      'app/server.mjs': '8f1d4e2a9c7b6051324f88c1e0a7b2d4c6e8f01234567890abcdef1234567890',
      'app/package.json': '3c2b1a0987654321fedcba0987654321fedcba0987654321fedcba0987654321',
      'config/policy.json': '7a6b5c4d3e2f109876543210fedcba9876543210fedcba9876543210fedcba98',
      'public/index.html': '11223344556677889900aabbccddeeff11223344556677889900aabbccddeeff',
    },
    ports: [
      { port: 8080, proto: 'tcp', exposure: 'proxy' },
      { port: 9100, proto: 'tcp', exposure: 'internal' },
    ],
    env: {
      NODE_ENV: 'production',
      LOG_LEVEL: 'info',
      SPRITE_REGION: 'fra',
      FLY_API_TOKEN: ['flyv1', 'demo', 'redacted', 'base', '0001'].join('_'),
      GITHUB_CONNECTOR_KEY: ['ghp', 'demoBase00001'].join('_'),
    },
    connectors: ['github'],
    packages: {
      node: '22.14.0',
      'sprite-agent-runtime': '1.2.0',
    },
  };

  const target = {
    id: 'snap-2026-12-25-b',
    capturedAt: '2026-12-25T17:55:00.000Z',
    sprite: 'pr-reviewer',
    files: {
      'app/server.mjs': 'aa99bb88cc77dd66ee55ff4433221100aabbccddeeff00112233445566778899',
      'app/package.json': '3c2b1a0987654321fedcba0987654321fedcba0987654321fedcba0987654321',
      'config/policy.json': '9f8e7d6c5b4a3210fedcba98765432109876543210fedcba9876543210fedcba',
      'public/index.html': '11223344556677889900aabbccddeeff11223344556677889900aabbccddeeff',
      '.env.debug': 'deadbeefcafebabe0011223344556677deadbeefcafebabe0011223344556677',
    },
    ports: [
      { port: 8080, proto: 'tcp', exposure: 'proxy' },
      { port: 9100, proto: 'tcp', exposure: 'internal' },
      { port: 9229, proto: 'tcp', exposure: 'public' },
    ],
    env: {
      NODE_ENV: 'production',
      LOG_LEVEL: 'debug',
      SPRITE_REGION: 'fra',
      FLY_API_TOKEN: ['flyv1', 'demo', 'redacted', 'target', '0002'].join('_'),
      GITHUB_CONNECTOR_KEY: ['ghp', 'demoBase00001'].join('_'),
      DEBUG_ADMIN_SECRET: ['sk', 'demo', 'placeholder', '00099'].join('-'),
    },
    connectors: ['github', 'slack'],
    packages: {
      node: '22.14.0',
      'sprite-agent-runtime': '1.2.1',
    },
  };

  return { base, target };
}
