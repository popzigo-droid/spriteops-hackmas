import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import {
  RISKY_DIR_PATTERN,
  RISKY_PATH_PATTERN,
  SENSITIVE_KEY_PATTERN,
  SENSITIVE_VALUE_PATTERNS,
} from './constants.mjs';

const SEVERITY_ORDER = Object.freeze({
  NONE: 0,
  LOW: 1,
  MEDIUM: 2,
  HIGH: 3,
  CRITICAL: 4,
});

function sha256Short(value) {
  return `sha256:${createHash('sha256').update(String(value)).digest('hex').slice(0, 12)}`;
}

function normalizePath(p) {
  return String(p).replace(/\\/g, '/').replace(/^\.\//, '');
}

function isSensitiveValue(value) {
  const str = String(value ?? '');
  return SENSITIVE_VALUE_PATTERNS.some((re) => re.test(str));
}

function isRiskyPath(filePath) {
  const norm = normalizePath(filePath);
  return RISKY_PATH_PATTERN.test(norm) || RISKY_DIR_PATTERN.test(norm);
}

/**
 * Masks environment variables so raw values never leave this module.
 * Secret keys and token-shaped values are strictly replaced by a short SHA-256 fingerprint.
 */
export function maskEnvKeys(envObj = {}) {
  const masked = Object.create(null);
  const entries = Object.entries(envObj ?? {}).sort(([a], [b]) => a.localeCompare(b));
  for (const [key, rawValue] of entries) {
    const valueStr = rawValue === undefined || rawValue === null ? '' : String(rawValue);
    const sensitive = SENSITIVE_KEY_PATTERN.test(key) || isSensitiveValue(valueStr);
    masked[key] = {
      sensitive,
      fingerprint: sha256Short(`${key}=${valueStr}`),
      valuePreview: sensitive ? '[REDACTED]' : '[MASKED_HASH_ONLY]',
      length: valueStr.length,
    };
  }
  return masked;
}

function normalizePortList(ports = []) {
  const map = new Map();
  for (const item of ports ?? []) {
    if (typeof item === 'number' || typeof item === 'string') {
      const portNum = Number(item);
      if (Number.isInteger(portNum) && portNum > 0 && portNum <= 65535) {
        const key = `${portNum}/tcp`;
        map.set(key, { port: portNum, proto: 'tcp', exposure: 'unknown' });
      }
      continue;
    }
    if (item && typeof item === 'object') {
      const portNum = Number(item.port);
      if (!Number.isInteger(portNum) || portNum <= 0 || portNum > 65535) continue;
      const proto = String(item.proto ?? 'tcp').toLowerCase();
      const exposure = String(item.exposure ?? 'internal').toLowerCase();
      const key = `${portNum}/${proto}`;
      map.set(key, { port: portNum, proto, exposure });
    }
  }
  return map;
}

function normalizeFileMap(files = {}) {
  const map = new Map();
  for (const [k, v] of Object.entries(files ?? {})) {
    map.set(normalizePath(k), String(v));
  }
  return map;
}

function highestSeverity(findings) {
  let maxName = 'NONE';
  let maxScore = 0;
  for (const finding of findings) {
    const level = SEVERITY_ORDER[finding.severity] ?? 0;
    if (level > maxScore) {
      maxScore = level;
      maxName = finding.severity;
    }
  }
  return maxName;
}

export function diffSnapshots(baseSnapshot, targetSnapshot) {
  if (!baseSnapshot || typeof baseSnapshot !== 'object' || !targetSnapshot || typeof targetSnapshot !== 'object') {
    throw new TypeError('Both baseSnapshot and targetSnapshot must be objects.');
  }

  const findings = [];
  let driftScore = 0;

  // 1. File hashes diff
  const baseFiles = normalizeFileMap(baseSnapshot.files);
  const targetFiles = normalizeFileMap(targetSnapshot.files);
  const filesAdded = [];
  const filesRemoved = [];
  const filesModified = [];

  for (const [path, hash] of targetFiles.entries()) {
    if (!baseFiles.has(path)) {
      const risky = isRiskyPath(path);
      filesAdded.push({ path, hash, risky });
      driftScore += risky ? 25 : 6;
      if (risky) {
        findings.push({
          code: 'RISKY_FILE_ADDED',
          severity: 'CRITICAL',
          message: `Sensitive path added: ${path}`,
        });
      }
    } else if (baseFiles.get(path) !== hash) {
      const risky = isRiskyPath(path);
      filesModified.push({ path, fromHash: baseFiles.get(path), toHash: hash, risky });
      driftScore += risky ? 20 : 5;
      if (risky) {
        findings.push({
          code: 'RISKY_FILE_MODIFIED',
          severity: 'HIGH',
          message: `Sensitive path modified: ${path}`,
        });
      }
    }
  }

  for (const [path, hash] of baseFiles.entries()) {
    if (!targetFiles.has(path)) {
      filesRemoved.push({ path, hash });
      driftScore += 4;
    }
  }

  filesAdded.sort((a, b) => a.path.localeCompare(b.path));
  filesRemoved.sort((a, b) => a.path.localeCompare(b.path));
  filesModified.sort((a, b) => a.path.localeCompare(b.path));

  // 2. Ports diff
  const basePorts = normalizePortList(baseSnapshot.ports);
  const targetPorts = normalizePortList(targetSnapshot.ports);
  const portsOpened = [];
  const portsClosed = [];
  const portsExposureChanged = [];

  for (const [key, entry] of targetPorts.entries()) {
    if (!basePorts.has(key)) {
      portsOpened.push(entry);
      const isPublic = entry.exposure === 'public';
      driftScore += isPublic ? 28 : 8;
      if (isPublic) {
        findings.push({
          code: 'NEW_PUBLIC_PORT',
          severity: 'CRITICAL',
          message: `New public port exposed: ${entry.port}/${entry.proto}`,
        });
      } else {
        findings.push({
          code: 'PORT_OPENED',
          severity: 'LOW',
          message: `Port opened (${entry.exposure}): ${entry.port}/${entry.proto}`,
        });
      }
    } else {
      const prev = basePorts.get(key);
      if (prev.exposure !== entry.exposure) {
        portsExposureChanged.push({
          port: entry.port,
          proto: entry.proto,
          fromExposure: prev.exposure,
          toExposure: entry.exposure,
        });
        const escalated = entry.exposure === 'public' && prev.exposure !== 'public';
        driftScore += escalated ? 25 : 6;
        if (escalated) {
          findings.push({
            code: 'PORT_EXPOSURE_ESCALATED',
            severity: 'CRITICAL',
            message: `Port ${entry.port}/${entry.proto} escalated from ${prev.exposure} to public`,
          });
        }
      }
    }
  }

  for (const [key, entry] of basePorts.entries()) {
    if (!targetPorts.has(key)) {
      portsClosed.push(entry);
      driftScore += 3;
    }
  }

  portsOpened.sort((a, b) => a.port - b.port);
  portsClosed.sort((a, b) => a.port - b.port);

  // 3. Env keys diff (values strictly masked)
  const baseEnv = maskEnvKeys(baseSnapshot.env);
  const targetEnv = maskEnvKeys(targetSnapshot.env);
  const envAdded = [];
  const envRemoved = [];
  const envChanged = [];

  for (const key of Object.keys(targetEnv).sort()) {
    const t = targetEnv[key];
    if (!Object.hasOwn(baseEnv, key)) {
      envAdded.push({ key, sensitive: t.sensitive, fingerprint: t.fingerprint });
      driftScore += t.sensitive ? 14 : 4;
      if (t.sensitive) {
        findings.push({
          code: 'SECRET_ENV_ADDED',
          severity: 'HIGH',
          message: `New sensitive env key added: ${key} (value redacted)`,
        });
      }
    } else {
      const b = baseEnv[key];
      if (b.fingerprint !== t.fingerprint) {
        envChanged.push({
          key,
          sensitive: b.sensitive || t.sensitive,
          fromFingerprint: b.fingerprint,
          toFingerprint: t.fingerprint,
          fingerprintChanged: true,
        });
        driftScore += b.sensitive || t.sensitive ? 10 : 3;
        if (b.sensitive || t.sensitive) {
          findings.push({
            code: 'SECRET_ENV_ROTATED',
            severity: 'MEDIUM',
            message: `Sensitive env key changed: ${key} (value redacted)`,
          });
        }
      }
    }
  }

  for (const key of Object.keys(baseEnv).sort()) {
    if (!Object.hasOwn(targetEnv, key)) {
      envRemoved.push({ key, sensitive: baseEnv[key].sensitive });
      driftScore += 4;
    }
  }

  // 4. Connectors & packages diff
  const baseConnectors = new Set(baseSnapshot.connectors ?? []);
  const targetConnectors = new Set(targetSnapshot.connectors ?? []);
  const connectorsAdded = [...targetConnectors].filter((c) => !baseConnectors.has(c)).sort();
  const connectorsRemoved = [...baseConnectors].filter((c) => !targetConnectors.has(c)).sort();
  if (connectorsAdded.length > 0) {
    driftScore += connectorsAdded.length * 6;
    findings.push({
      code: 'CONNECTOR_ADDED',
      severity: 'MEDIUM',
      message: `Sprites connector(s) added: ${connectorsAdded.join(', ')}`,
    });
  }

  const basePkgs = baseSnapshot.packages ?? {};
  const targetPkgs = targetSnapshot.packages ?? {};
  const packagesChanged = [];
  const pkgNames = new Set([...Object.keys(basePkgs), ...Object.keys(targetPkgs)]);
  for (const name of [...pkgNames].sort()) {
    const fromVer = Object.hasOwn(basePkgs, name) ? String(basePkgs[name]) : null;
    const toVer = Object.hasOwn(targetPkgs, name) ? String(targetPkgs[name]) : null;
    if (fromVer !== toVer) {
      packagesChanged.push({ name, fromVersion: fromVer, toVersion: toVer });
      driftScore += 3;
    }
  }

  const boundedScore = Math.min(100, driftScore);
  let severity = highestSeverity(findings);
  if (severity === 'NONE' && boundedScore > 0) {
    severity = boundedScore >= 25 ? 'MEDIUM' : 'LOW';
  }

  const hasDrift =
    filesAdded.length > 0 ||
    filesRemoved.length > 0 ||
    filesModified.length > 0 ||
    portsOpened.length > 0 ||
    portsClosed.length > 0 ||
    portsExposureChanged.length > 0 ||
    envAdded.length > 0 ||
    envRemoved.length > 0 ||
    envChanged.length > 0 ||
    connectorsAdded.length > 0 ||
    connectorsRemoved.length > 0 ||
    packagesChanged.length > 0;

  return {
    baseId: baseSnapshot.id ?? 'base',
    targetId: targetSnapshot.id ?? 'target',
    sprite: targetSnapshot.sprite ?? baseSnapshot.sprite ?? 'unknown',
    baseCapturedAt: baseSnapshot.capturedAt ?? null,
    targetCapturedAt: targetSnapshot.capturedAt ?? null,
    hasDrift,
    driftScore: boundedScore,
    severity,
    secretValuesExposed: false,
    summary: {
      filesAdded: filesAdded.length,
      filesRemoved: filesRemoved.length,
      filesModified: filesModified.length,
      portsOpened: portsOpened.length,
      portsClosed: portsClosed.length,
      portsExposureChanged: portsExposureChanged.length,
      envAdded: envAdded.length,
      envRemoved: envRemoved.length,
      envChanged: envChanged.length,
      connectorsAdded: connectorsAdded.length,
      connectorsRemoved: connectorsRemoved.length,
      packagesChanged: packagesChanged.length,
      findingsCount: findings.length,
    },
    files: { added: filesAdded, removed: filesRemoved, modified: filesModified },
    ports: {
      opened: portsOpened,
      closed: portsClosed,
      exposureChanged: portsExposureChanged,
      newPublicPorts: portsOpened.filter((p) => p.exposure === 'public'),
    },
    env: { added: envAdded, removed: envRemoved, changed: envChanged },
    connectors: { added: connectorsAdded, removed: connectorsRemoved },
    packages: { changed: packagesChanged },
    findings: findings.sort(
      (a, b) => (SEVERITY_ORDER[b.severity] ?? 0) - (SEVERITY_ORDER[a.severity] ?? 0),
    ),
  };
}

const DEFAULT_IGNORED_DIRS = new Set(['.git', 'node_modules', '.next', 'dist', 'coverage']);

export function captureDirectorySnapshot(dirPath, options = {}) {
  const maxFiles = options.maxFiles ?? 500;
  const files = Object.create(null);
  let count = 0;

  function walk(currentDir) {
    if (count >= maxFiles) return;
    const entries = readdirSync(currentDir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      if (count >= maxFiles) break;
      if (entry.isDirectory()) {
        if (DEFAULT_IGNORED_DIRS.has(entry.name)) continue;
        walk(join(currentDir, entry.name));
      } else if (entry.isFile()) {
        const full = join(currentDir, entry.name);
        const rel = relative(dirPath, full).split(sep).join('/');
        const content = readFileSync(full);
        files[rel] = createHash('sha256').update(content).digest('hex');
        count += 1;
      }
    }
  }

  walk(dirPath);
  return {
    id: options.id ?? `dir:${relative(process.cwd(), dirPath) || '.'}`,
    capturedAt: new Date().toISOString(),
    sprite: options.sprite ?? 'local-dir',
    files,
    ports: options.ports ?? [],
    env: options.env ?? {},
    connectors: options.connectors ?? [],
    packages: options.packages ?? {},
  };
}

export function loadSnapshot(targetPath) {
  const st = statSync(targetPath);
  if (st.isDirectory()) {
    return captureDirectorySnapshot(targetPath);
  }
  return JSON.parse(readFileSync(targetPath, 'utf8'));
}

export function shouldFailDiff(diff, failOn) {
  if (!failOn) return false;
  const threshold = SEVERITY_ORDER[String(failOn).toUpperCase()];
  if (threshold === undefined) {
    throw new RangeError(`Invalid failOn severity "${failOn}". Expected low|medium|high|critical.`);
  }
  return (SEVERITY_ORDER[diff.severity] ?? 0) >= threshold;
}

export function formatDiffText(diff) {
  const lines = [
    `SpriteOps Snapshot Diff: ${diff.baseId} -> ${diff.targetId} (${diff.sprite})`,
    `Severity: ${diff.severity} | Drift Score: ${diff.driftScore}/100 | Secrets Exposed: NO`,
    `Files: +${diff.summary.filesAdded} ~${diff.summary.filesModified} -${diff.summary.filesRemoved}`,
    `Ports: +${diff.summary.portsOpened} ~${diff.summary.portsExposureChanged} -${diff.summary.portsClosed}`,
    `Env Keys (masked): +${diff.summary.envAdded} ~${diff.summary.envChanged} -${diff.summary.envRemoved}`,
    `Connectors: +${diff.summary.connectorsAdded} -${diff.summary.connectorsRemoved} | Packages changed: ${diff.summary.packagesChanged}`,
  ];
  if (diff.findings.length > 0) {
    lines.push('Findings:');
    for (const f of diff.findings) {
      lines.push(`  [${f.severity}] ${f.code}: ${f.message}`);
    }
  } else {
    lines.push('Findings: none');
  }
  return lines.join('\n');
}
