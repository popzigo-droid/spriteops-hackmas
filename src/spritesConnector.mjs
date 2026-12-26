/**
 * Fly.io Sprites Connector Gateway client & zero-secret proxy helper.
 *
 * Inside a Fly.io Sprite, outbound API calls are routed through the Sprites
 * Gateway so provider tokens never live inside the container filesystem or env:
 *   - Sprites v2: http://sprite.internal/v1/gateway/<provider>/<connection_id>/<path>
 *   - Sprites v1: https://api.sprites.dev/v1/gateway/<provider>/<connection_id>/<path>
 *
 * Locally (outside a Sprite), dry-run mode simulates the gateway trace safely
 * without requiring network access or provider credentials.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const SPRITES_API_VERSION = '2026-12-01';
export const SPRITES_V1_GATEWAY = 'https://api.sprites.dev/v1/gateway';
export const SPRITES_V2_GATEWAY = 'http://sprite.internal/v1/gateway';

export const CONNECTOR_PRESETS = Object.freeze({
  github: Object.freeze({
    provider: 'github',
    defaultPath: 'user/repos',
    method: 'GET',
    purpose: 'Inspect agent repositories & workflow status via Sprites GitHub connector',
  }),
  slack: Object.freeze({
    provider: 'slack',
    defaultPath: 'chat.postMessage',
    method: 'POST',
    purpose: 'Send budget guard & snapshot drift alerts via Sprites Slack connector',
  }),
  box: Object.freeze({
    provider: 'box',
    defaultPath: 'folders/0/items',
    method: 'GET',
    purpose: 'Archive compliance & snapshot diff bundles via Sprites Box connector',
  }),
  openrouter: Object.freeze({
    provider: 'openrouter',
    defaultPath: 'models',
    method: 'GET',
    purpose: 'Query model catalog via Sprites OpenRouter connector without API key in Sprite',
  }),
  custom: Object.freeze({
    provider: 'custom_api',
    defaultPath: 'health',
    method: 'GET',
    purpose: 'Call an org-scoped custom HTTP connector registered in Sprites control plane',
  }),
});

const SLUG_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const FORBIDDEN_HEADER_NAMES = new Set([
  'authorization',
  'proxy-authorization',
  'x-api-key',
  'x-auth-token',
  'cookie',
  'set-cookie',
]);

export function detectSpriteRuntime(env = process.env) {
  const spriteName = env.SPRITE_NAME || env.SPRITE_ID || null;
  const spriteInternal = Boolean(env.SPRITE_INTERNAL || env.SPRITES_API_VERSION || spriteName);
  const flyMachine = Boolean(env.FLY_APP_NAME || env.FLY_MACHINE_ID);

  return {
    environment: spriteInternal ? 'fly-sprite' : flyMachine ? 'fly-machine' : 'local-dry-run',
    insideSprite: spriteInternal,
    insideFlyMachine: flyMachine,
    spriteName,
    flyAppName: env.FLY_APP_NAME || null,
    recommendedGateway: spriteInternal ? 'v2' : 'v1',
    gatewayBase: spriteInternal ? SPRITES_V2_GATEWAY : SPRITES_V1_GATEWAY,
  };
}

export function sanitizeConnectorHeaders(headers = {}) {
  const clean = {};
  const stripped = [];
  for (const [rawKey, value] of Object.entries(headers ?? {})) {
    const key = String(rawKey).trim();
    if (!key) continue;
    if (FORBIDDEN_HEADER_NAMES.has(key.toLowerCase())) {
      stripped.push(key);
      continue;
    }
    clean[key] = String(value);
  }
  return { clean, stripped };
}

function validateGatewayBaseUrl(rawBase) {
  let parsed;
  try {
    parsed = new URL(rawBase);
  } catch {
    throw new RangeError(`Invalid gatewayBaseUrl "${rawBase}".`);
  }
  const host = parsed.hostname.toLowerCase();
  const isOfficial =
    (parsed.protocol === 'http:' && host === 'sprite.internal') ||
    (parsed.protocol === 'https:' && host === 'api.sprites.dev');
  const isLoopback =
    (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
    (host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]');
  if (!isOfficial && !isLoopback) {
    throw new RangeError(
      `Disallowed gateway host "${parsed.hostname}": expected sprite.internal, api.sprites.dev, or loopback for local tests.`,
    );
  }
  return rawBase.replace(/\/+$/, '');
}

export function buildConnectorGatewayUrl({
  provider = 'github',
  connectionId = '',
  path = '',
  gateway = 'v2',
  gatewayBaseUrl = '',
} = {}) {
  const cleanProvider = String(provider).trim();
  if (!SLUG_PATTERN.test(cleanProvider)) {
    throw new RangeError(`Invalid connector provider "${provider}".`);
  }

  const cleanConn = String(connectionId ?? '').trim();
  if (cleanConn && !SLUG_PATTERN.test(cleanConn)) {
    throw new RangeError(`Invalid connectionId "${connectionId}".`);
  }

  const rawPath = String(path ?? '').trim().replace(/^\/+/, '');
  if (!rawPath) {
    throw new RangeError('Connector API path must be a non-empty relative path.');
  }
  if (
    /^[a-z][a-z0-9+.-]*:\/\//i.test(rawPath) ||
    rawPath.includes('@') ||
    rawPath.includes('\\') ||
    rawPath.includes('\0') ||
    rawPath.includes('?') ||
    rawPath.includes('#')
  ) {
    throw new RangeError('Connector path must be a clean relative path without scheme, query, fragment, backslash, or userinfo.');
  }
  const segments = rawPath.split('/');
  for (const seg of segments) {
    let decoded = seg;
    try {
      decoded = decodeURIComponent(seg);
    } catch {
      throw new RangeError('Connector path contains malformed percent-encoding.');
    }
    if (
      seg === '' ||
      seg === '.' ||
      seg === '..' ||
      decoded === '.' ||
      decoded === '..' ||
      decoded.includes('/') ||
      decoded.includes('\\') ||
      decoded.includes('\0')
    ) {
      throw new RangeError('Connector path contains invalid or traversal segments.');
    }
  }

  let base = String(gatewayBaseUrl ?? '').trim().replace(/\/+$/, '');
  if (!base) {
    if (gateway === 'v1') {
      base = SPRITES_V1_GATEWAY;
    } else if (gateway === 'v2') {
      base = SPRITES_V2_GATEWAY;
    } else {
      throw new RangeError(`Unsupported gateway "${gateway}": expected "v1" or "v2".`);
    }
  } else {
    base = validateGatewayBaseUrl(base);
  }

  const encodedPath = segments.map((s) => encodeURIComponent(s)).join('/');
  const parts = [base, encodeURIComponent(cleanProvider)];
  if (cleanConn) {
    parts.push(encodeURIComponent(cleanConn));
  }
  parts.push(encodedPath);
  return parts.join('/');
}

/**
 * Discovers connector status inside a Fly.io Sprite via the official
 * `sprite-env connectors find <service>` CLI (no shell interpolation).
 * Outside a Sprite, returns a structured unavailable result instead of throwing.
 */
export async function discoverSpriteConnector(service = 'github', options = {}) {
  const cleanService = String(service ?? '').trim();
  if (!SLUG_PATTERN.test(cleanService)) {
    throw new RangeError(`Invalid service name "${service}".`);
  }
  const execFn = options.execFileImpl ?? execFileAsync;
  const runtime = detectSpriteRuntime(options.env ?? process.env);

  try {
    const { stdout } = await execFn('sprite-env', ['connectors', 'find', cleanService], {
      timeout: Number(options.timeoutMs ?? 4000),
      windowsHide: true,
    });
    const raw = String(stdout ?? '').trim();
    let parsed = null;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = { raw };
    }
    const status = String(parsed?.status ?? (raw.toLowerCase().includes('connected') ? 'connected' : 'unknown'));
    return {
      ok: true,
      service: cleanService,
      runtime: runtime.environment,
      source: 'sprite-env',
      status,
      details: parsed,
    };
  } catch (err) {
    const missing = err?.code === 'ENOENT';
    return {
      ok: false,
      service: cleanService,
      runtime: runtime.environment,
      source: missing ? 'sprite-env-unavailable' : 'sprite-env-error',
      status: missing ? 'unavailable_outside_sprite' : 'error',
      message: missing
        ? 'sprite-env CLI not found in local environment. Run inside a Fly.io Sprite to query live org connectors.'
        : String(err?.message ?? 'sprite-env execution failed.'),
    };
  }
}

function buildDryRunPayload(provider, path, method) {
  if (provider === 'github') {
    return {
      connector: 'github',
      endpoint: path,
      sampleItems: [
        { name: 'spriteops', private: false, defaultBranch: 'main', ciStatus: 'passing' },
        { name: 'agent-sandbox-recipes', private: false, defaultBranch: 'main', ciStatus: 'passing' },
      ],
    };
  }
  if (provider === 'slack') {
    return {
      connector: 'slack',
      endpoint: path,
      ok: true,
      channel: '#spriteops-alerts',
      note: 'Simulated Slack dispatch via Sprites gateway (no SLACK_TOKEN in container)',
    };
  }
  if (provider === 'box') {
    return {
      connector: 'box',
      endpoint: path,
      folderId: '0',
      entries: [
        { type: 'file', name: 'snapshot-diff-2026-12-25.json', sha256Prefix: '8f1d4e2a9c7b' },
      ],
    };
  }
  return {
    connector: provider,
    method,
    endpoint: path,
    note: 'Simulated Sprites connector gateway response',
  };
}

export async function invokeSpritesConnector(options = {}) {
  const presetKey = String(options.provider ?? 'github').trim().toLowerCase();
  const preset = CONNECTOR_PRESETS[presetKey] ?? null;
  const provider = preset ? preset.provider : String(options.provider ?? 'github').trim();
  const path = options.path ? String(options.path) : preset?.defaultPath ?? 'status';
  const method = String(options.method ?? preset?.method ?? 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'POST') {
    throw new RangeError(`Unsupported connector HTTP method "${method}": expected GET or POST.`);
  }

  const runtime = detectSpriteRuntime(options.env ?? process.env);
  const gateway = options.gateway ?? runtime.recommendedGateway;
  const gatewayUrl = buildConnectorGatewayUrl({
    provider,
    connectionId: options.connectionId ?? '',
    path,
    gateway,
    gatewayBaseUrl: options.gatewayBaseUrl ?? options.env?.SPRITEOPS_GATEWAY_URL ?? '',
  });

  const { clean: cleanHeaders, stripped } = sanitizeConnectorHeaders(options.headers);
  const requestHeaders = {
    Accept: 'application/json',
    'Sprites-Api-Version': SPRITES_API_VERSION,
    ...cleanHeaders,
  };
  if (method === 'POST') {
    requestHeaders['Content-Type'] = 'application/json';
  }

  const live = Boolean(options.live ?? (options.env?.SPRITEOPS_CONNECTOR_LIVE === '1'));
  const invokedAt = new Date().toISOString();

  if (!live) {
    return {
      ok: true,
      mode: 'dry-run',
      invokedAt,
      runtime: runtime.environment,
      gateway,
      gatewayUrl,
      provider,
      connectionId: options.connectionId || null,
      method,
      zeroSecretsInContainer: true,
      strippedSecretHeaders: stripped,
      statusCode: 200,
      response: buildDryRunPayload(provider, path, method),
    };
  }

  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchFn !== 'function') {
    throw new Error('Global fetch is unavailable in this Node.js runtime.');
  }

  const fetchOpts = {
    method,
    headers: requestHeaders,
    signal: AbortSignal.timeout(Number(options.timeoutMs ?? 8000)),
  };
  if (method === 'POST' && options.body !== undefined) {
    fetchOpts.body = typeof options.body === 'string' ? options.body : JSON.stringify(options.body);
  }

  const res = await fetchFn(gatewayUrl, fetchOpts);
  const contentType = String(res.headers?.get?.('content-type') ?? '');
  let parsedBody = null;
  if (contentType.includes('application/json')) {
    parsedBody = await res.json();
  } else {
    const text = await res.text();
    parsedBody = { rawTextPreview: text.slice(0, 512) };
  }

  return {
    ok: res.ok,
    mode: 'live-gateway',
    invokedAt,
    runtime: runtime.environment,
    gateway,
    gatewayUrl,
    provider,
    connectionId: options.connectionId || null,
    method,
    zeroSecretsInContainer: true,
    strippedSecretHeaders: stripped,
    statusCode: res.status,
    response: parsedBody,
  };
}

export function formatConnectorText(result) {
  return [
    `SpriteOps Sprites Connector [${result.mode.toUpperCase()}]`,
    `  Provider   : ${result.provider}${result.connectionId ? ` (connection: ${result.connectionId})` : ''}`,
    `  Gateway    : ${result.gateway} -> ${result.gatewayUrl}`,
    `  Method     : ${result.method} | HTTP ${result.statusCode} | Zero-Secret Proxy: ${result.zeroSecretsInContainer}`,
    `  Stripped   : ${result.strippedSecretHeaders.length} secret header(s)`,
  ].join('\n');
}
