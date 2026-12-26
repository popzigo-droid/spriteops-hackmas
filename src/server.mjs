import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  APP_NAME,
  createInitialFleetState,
  createSampleSnapshotPair,
  VERSION,
} from './constants.mjs';
import { advanceFleetIdle, estimateInstanceHourlyUsd, evaluateBudgetGuard } from './budgetGuard.mjs';
import { calculateFleetPlan } from './planner.mjs';
import { diffSnapshots } from './snapshotDiff.mjs';
import {
  CONNECTOR_PRESETS,
  detectSpriteRuntime,
  discoverSpriteConnector,
  invokeSpritesConnector,
  SPRITES_V1_GATEWAY,
  SPRITES_V2_GATEWAY,
} from './spritesConnector.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = join(__dirname, '..', 'public');
const MAX_BODY_BYTES = 32 * 1024;
const MAX_SSE_CLIENTS = 100;

export const STRICT_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

const STATIC_ASSETS = new Map([
  ['/', { file: 'index.html', contentType: 'text/html; charset=utf-8' }],
  ['/index.html', { file: 'index.html', contentType: 'text/html; charset=utf-8' }],
  ['/app.js', { file: 'app.js', contentType: 'text/javascript; charset=utf-8' }],
  ['/style.css', { file: 'style.css', contentType: 'text/css; charset=utf-8' }],
  ['/favicon.svg', { file: 'favicon.svg', contentType: 'image/svg+xml' }],
]);

function applySecurityHeaders(res) {
  res.setHeader('Content-Security-Policy', STRICT_CSP);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  applySecurityHeaders(res);
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const contentType = String(req.headers['content-type'] ?? '');
    if (contentType && !contentType.toLowerCase().includes('application/json')) {
      const err = new Error('Unsupported Content-Type: expected application/json.');
      err.statusCode = 415;
      reject(err);
      return;
    }

    const declaredLength = Number(req.headers['content-length'] ?? 0);
    if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
      const err = new Error('Request payload exceeds 32 KB limit.');
      err.statusCode = 413;
      req.resume();
      reject(err);
      return;
    }

    let size = 0;
    let settled = false;
    const chunks = [];
    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        settled = true;
        chunks.length = 0;
        const err = new Error('Request payload exceeds 32 KB limit.');
        err.statusCode = 413;
        req.resume();
        reject(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        const err = new Error('Malformed JSON request body.');
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on('error', (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
  });
}

function enrichFleet(fleetState, lastGuard) {
  const instances = fleetState.instances.map((inst) => ({
    ...inst,
    hourlyUsd: Math.round(estimateInstanceHourlyUsd(inst) * 10000) / 10000,
  }));
  const activeCount = instances.filter((i) => i.state === 'awake' || i.state === 'running').length;
  const sleepingCount = instances.length - activeCount;
  const hourlyBurnUsd = instances
    .filter((i) => i.state === 'awake' || i.state === 'running')
    .reduce((sum, i) => sum + i.hourlyUsd, 0);

  return {
    version: VERSION,
    mode: Boolean(process.env.FLY_API_TOKEN) ? 'token-present-readonly' : 'dry-run',
    flyTokenConfigured: Boolean(process.env.FLY_API_TOKEN),
    cycleSpentUsd: fleetState.cycleSpentUsd,
    policy: fleetState.policy,
    summary: {
      totalInstances: instances.length,
      activeCount,
      sleepingCount,
      hourlyBurnUsd: Math.round(hourlyBurnUsd * 10000) / 10000,
    },
    instances,
    lastGuard,
  };
}

function parseEnvNonNegativeNumber(raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function applyPolicyFromEnv(fleet, env) {
  const maxUsd = parseEnvNonNegativeNumber(env.SPRITEOPS_MAX_USD, fleet.policy?.maxUsd ?? 5);
  const idleThresholdSeconds = parseEnvNonNegativeNumber(
    env.SPRITEOPS_IDLE_THRESHOLD_SEC,
    fleet.policy?.idleThresholdSeconds ?? 300,
  );
  return {
    ...fleet,
    policy: {
      ...(fleet.policy ?? {}),
      maxUsd,
      idleThresholdSeconds,
    },
  };
}

export function createSpriteOpsServer(options = {}) {
  const env = options.env ?? process.env;
  const startedAt = Date.now();
  let fleetState = options.initialFleet
    ? applyPolicyFromEnv(options.initialFleet, env)
    : applyPolicyFromEnv(createInitialFleetState(), env);
  const samplePair = options.snapshotPair ?? createSampleSnapshotPair();
  const cachedDiff = diffSnapshots(samplePair.base, samplePair.target);
  let lastGuard = evaluateBudgetGuard(fleetState, {});
  const connectorLiveDefault = env.SPRITEOPS_CONNECTOR_LIVE === '1';
  const runtimeInfo = detectSpriteRuntime(env);
  const eventLog = [
    {
      at: new Date().toISOString(),
      type: 'BOOT',
      message: `SpriteOps booted (${runtimeInfo.environment}, connector=${connectorLiveDefault ? 'live' : 'dry-run'}, cap=$${fleetState.policy.maxUsd.toFixed(2)}).`,
      status: lastGuard.status,
    },
  ];
  const sseClients = new Set();
  const connectorHistory = [];

  function pushEvent(entry) {
    eventLog.unshift(entry);
    if (eventLog.length > 25) eventLog.length = 25;
  }

  function broadcastSse(eventName, data) {
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of sseClients) {
      if (!client.writableEnded) {
        client.write(frame);
      }
    }
  }

  function loadAsset(entry) {
    return readFileSync(join(PUBLIC_DIR, entry.file));
  }

  const assetCache = new Map();
  for (const [route, meta] of STATIC_ASSETS.entries()) {
    assetCache.set(route, {
      contentType: meta.contentType,
      buffer: loadAsset(meta),
    });
  }

  const heartbeat = setInterval(() => {
    for (const client of sseClients) {
      if (!client.writableEnded) {
        client.write(': heartbeat\n\n');
      }
    }
  }, 15000);
  heartbeat.unref();

  const server = createServer(async (req, res) => {
    const method = req.method ?? 'GET';
    let pathname = '/';
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      pathname = url.pathname;
    } catch {
      sendJson(res, 400, { error: 'Invalid request URL.' });
      return;
    }

    if (method === 'GET' && pathname === '/favicon.ico') {
      applySecurityHeaders(res);
      res.writeHead(204);
      res.end();
      return;
    }

    if (method === 'GET' && assetCache.has(pathname)) {
      const asset = assetCache.get(pathname);
      applySecurityHeaders(res);
      res.writeHead(200, {
        'Content-Type': asset.contentType,
        'Cache-Control': 'no-store',
        'Content-Length': asset.buffer.length,
      });
      res.end(asset.buffer);
      return;
    }

    if (method === 'GET' && pathname === '/api/health') {
      const mem = process.memoryUsage();
      sendJson(res, 200, {
        ok: true,
        service: APP_NAME,
        version: VERSION,
        mode: Boolean(env.FLY_API_TOKEN) ? 'token-present-readonly' : 'dry-run',
        environment: runtimeInfo.environment,
        connectorLive: env.SPRITEOPS_CONNECTOR_LIVE === '1',
        flyTokenConfigured: Boolean(env.FLY_API_TOKEN),
        policyMaxUsd: fleetState.policy.maxUsd,
        idleThresholdSeconds: fleetState.policy.idleThresholdSeconds,
        activeSseClients: sseClients.size,
        memoryRssMb: Math.round((mem.rss / 1048576) * 10) / 10,
        uptimeSec: Math.round((Date.now() - startedAt) / 1000),
        timestamp: new Date().toISOString(),
      });
      return;
    }

    if (method === 'GET' && pathname === '/api/fleet') {
      sendJson(res, 200, {
        ...enrichFleet(fleetState, lastGuard),
        events: eventLog,
      });
      return;
    }

    if (method === 'GET' && pathname === '/api/snapshots/diff') {
      sendJson(res, 200, cachedDiff);
      return;
    }

    if (method === 'GET' && pathname === '/api/connectors') {
      sendJson(res, 200, {
        runtime: detectSpriteRuntime(env),
        liveByDefault: env.SPRITEOPS_CONNECTOR_LIVE === '1',
        gatewayUrls: {
          v2: SPRITES_V2_GATEWAY,
          v1: SPRITES_V1_GATEWAY,
        },
        presets: CONNECTOR_PRESETS,
        recent: connectorHistory,
      });
      return;
    }

    if (method === 'GET' && pathname === '/api/connectors/discover') {
      try {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        const service = url.searchParams.get('service') ?? 'github';
        const discovery = await discoverSpriteConnector(service, {
          env,
          execFileImpl: options.discoverExecImpl,
        });
        sendJson(res, 200, discovery);
      } catch (err) {
        sendJson(res, 400, { error: err.message });
      }
      return;
    }

    if (method === 'POST' && pathname === '/api/connector/invoke') {
      try {
        const body = await readJsonBody(req);
        const result = await invokeSpritesConnector({
          provider: body.provider,
          connectionId: body.connectionId,
          path: body.path,
          gateway: body.gateway,
          method: body.method,
          body: body.body,
          live: body.live === undefined ? undefined : Boolean(body.live),
          env,
          fetchImpl: options.connectorFetchImpl,
        });
        connectorHistory.unshift(result);
        if (connectorHistory.length > 10) connectorHistory.length = 10;
        pushEvent({
          at: result.invokedAt,
          type: 'CONNECTOR',
          status: result.ok ? 'OK' : 'WARNING',
          message: `Connector ${result.provider} (${result.gateway}) -> HTTP ${result.statusCode} [0 secrets]`,
        });
        const fleetPayload = { ...enrichFleet(fleetState, lastGuard), events: eventLog };
        broadcastSse('connector', { result, fleet: fleetPayload });
        sendJson(res, result.ok ? 200 : 502, { result, fleet: fleetPayload });
      } catch (err) {
        const status = err.statusCode ?? 400;
        sendJson(res, status, { error: err.message }, status === 413 ? { Connection: 'close' } : {});
      }
      return;
    }

    if (method === 'GET' && pathname === '/api/stream') {
      if (sseClients.size >= MAX_SSE_CLIENTS) {
        sendJson(res, 503, { error: 'SSE client limit reached.' });
        return;
      }
      applySecurityHeaders(res);
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write(
        `event: fleet\ndata: ${JSON.stringify({ ...enrichFleet(fleetState, lastGuard), events: eventLog })}\n\n`,
      );
      res.write(`event: snapshot\ndata: ${JSON.stringify(cachedDiff)}\n\n`);
      sseClients.add(res);
      req.on('close', () => {
        sseClients.delete(res);
      });
      return;
    }

    if (method === 'POST' && pathname === '/api/plan') {
      try {
        const body = await readJsonBody(req);
        const plan = calculateFleetPlan(body);
        sendJson(res, 200, plan);
      } catch (err) {
        const status = err.statusCode ?? 400;
        sendJson(res, status, { error: err.message }, status === 413 ? { Connection: 'close' } : {});
      }
      return;
    }

    if (method === 'POST' && pathname === '/api/guard/evaluate') {
      try {
        const body = await readJsonBody(req);
        const overrides = {};
        if (body.maxUsd !== undefined) overrides.maxUsd = Number(body.maxUsd);
        if (body.maxHourlyUsd !== undefined) overrides.maxHourlyUsd = Number(body.maxHourlyUsd);
        if (body.idleThresholdSeconds !== undefined) {
          overrides.idleThresholdSeconds = Number(body.idleThresholdSeconds);
        }
        const apply = body.apply !== false;
        const result = evaluateBudgetGuard(fleetState, overrides);
        if (apply) {
          fleetState = result.nextState;
        }
        lastGuard = result;
        pushEvent({
          at: result.evaluatedAt,
          type: 'GUARD',
          status: result.status,
          message: `Guard ${result.status}: ${result.metrics.actionsTriggered} action(s), saved $${result.metrics.savedHourlyUsd.toFixed(4)}/h.`,
        });
        const payload = { ...enrichFleet(fleetState, lastGuard), events: eventLog };
        broadcastSse('guard', { result, fleet: payload });
        sendJson(res, 200, { result, fleet: payload });
      } catch (err) {
        const status = err.statusCode ?? 400;
        sendJson(res, status, { error: err.message }, status === 413 ? { Connection: 'close' } : {});
      }
      return;
    }

    if (method === 'POST' && pathname === '/api/fleet/tick') {
      try {
        const body = await readJsonBody(req);
        const deltaSeconds = body.deltaSeconds === undefined ? 60 : Number(body.deltaSeconds);
        fleetState = advanceFleetIdle(fleetState, deltaSeconds);
        lastGuard = evaluateBudgetGuard(fleetState, {});
        pushEvent({
          at: new Date().toISOString(),
          type: 'TICK',
          status: lastGuard.status,
          message: `Simulated +${deltaSeconds}s runtime/idle elapsed across active instances.`,
        });
        const payload = { ...enrichFleet(fleetState, lastGuard), events: eventLog };
        broadcastSse('fleet', payload);
        sendJson(res, 200, payload);
      } catch (err) {
        const status = err.statusCode ?? 400;
        sendJson(res, status, { error: err.message }, status === 413 ? { Connection: 'close' } : {});
      }
      return;
    }

    if (method === 'POST' && pathname === '/api/guard/reset') {
      fleetState = applyPolicyFromEnv(createInitialFleetState(), env);
      lastGuard = evaluateBudgetGuard(fleetState, {});
      pushEvent({
        at: new Date().toISOString(),
        type: 'RESET',
        status: lastGuard.status,
        message: 'Demo fleet reset to initial 6-instance telemetry snapshot.',
      });
      const payload = { ...enrichFleet(fleetState, lastGuard), events: eventLog };
      broadcastSse('fleet', payload);
      sendJson(res, 200, payload);
      return;
    }

    if (pathname.startsWith('/api/')) {
      sendJson(res, method === 'GET' || method === 'POST' ? 404 : 405, {
        error: method === 'GET' || method === 'POST' ? 'API route not found.' : 'Method not allowed.',
      });
      return;
    }

    sendJson(res, 404, { error: 'Not found.' });
  });

  function closeAll() {
    clearInterval(heartbeat);
    for (const client of sseClients) {
      if (!client.writableEnded) {
        client.end();
      }
    }
    sseClients.clear();
    return new Promise((resolve) => {
      server.close(() => resolve());
    });
  }

  return { server, closeAll };
}
