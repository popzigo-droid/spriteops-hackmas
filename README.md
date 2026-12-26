# SpriteOps v1.0.0

**Zero-dependency ephemeral micro-VM & Fly.io Sprites fleet supervisor, snapshot differ, budget circuit-breaker, and CSP-strict live telemetry dashboard.**

Built as a clean, self-contained **MIT open-source** toolkit using pure **Node.js ESM (`>= 20`)** with **0 runtime npm dependencies**.

> **Honest Scope Notice (`dry-run` vs. Live Fly.io):**
> Out of the box, SpriteOps runs locally in safe **`dry-run` telemetry mode** using deterministic sample fleet/snapshot data or your own local JSON files and directory snapshots. No billable Fly.io API mutations are executed automatically. If `FLY_API_TOKEN` is present in the environment, SpriteOps reports `token-present-readonly` mode and **never logs, returns, or exposes the token value**. Live write/stop API calls against your Fly.io account are intentionally left opt-in so you can verify plans, diffs, and budget rules safely first.

---

## Features

- **`plan`** — Deterministic fleet & cost estimator for both **Fly.io Sprites** and **Fly Machines** (`shared-cpu-1x` / `2x` / `performance-1x`). Enforces a hard monthly budget cap (`--max-usd 0` or any custom USD limit), computes scale-to-zero savings vs. 24/7 baseline, and recommends exact safe instance counts or daily runtime caps.
- **`snapshot-diff`** — Structured security & drift diff between two sandbox snapshots (JSON files or live local directories). Tracks file SHA-256 changes, risky paths (`.env`, `.ssh/`, `id_rsa`, etc.), opened/escalated public ports, connector changes, and package updates. **Strictly masks all environment variable values** — secret keys and token-shaped values are replaced with `[REDACTED]` and compared only via truncated SHA-256 fingerprints.
- **`budget-guard`** — Deterministic circuit-breaker that marks idle micro-VMs for sleep/stop (`SLEEP_IDLE`), throttles high hourly burn (`THROTTLE_HIGH_BURN`), and triggers `HARD_STOP` when cycle spend reaches `maxUsd` (or when `maxUsd === 0` with active billable compute). Protected control-plane instances raise `ALERT_PROTECTED_INSTANCE` instead of silently disappearing.
- **`connector`** — Zero-secret **Fly.io Sprites Connector Gateway** client (`http://sprite.internal/v1/gateway/<provider>/<path>` on Sprites v2 or `https://api.sprites.dev/v1/gateway/<provider>/<path>` on Sprites v1). Supports `github`, `slack`, `box`, `openrouter`, and custom org connectors while stripping raw `Authorization` / `X-Api-Key` / `Cookie` headers so provider tokens never live inside the Sprite.
- **`serve` / `demo`** — Built-in zero-dependency HTTP + **Server-Sent Events (SSE)** live dashboard (`http://127.0.0.1:4180`) with strict CSP headers, zero `innerHTML`, zero inline scripts/styles, zero external CDNs, and live simulation controls (`Simulate +1m`, `Run Budget Guard`, `Reset`, interactive Cost Planner, and **Sprites Connector Gateway** tester).
- **`init` / `status`** — Bootstraps `spriteops.config.json` and sample snapshot JSON files in any directory, and prints current fleet status in human-readable text or `--json` for CI pipelines.

---

## Quick Start

```bash
# Requires Node.js >= 20 (zero npm install needed)
node bin/spriteops.mjs --help

# Run the automated test suite (38 unit + integration + security + deploy tests)
npm test

# Run syntax check, full-repo hygiene scan, and real latency/memory benchmark
npm run verify

# 1. Estimate cost with a hard budget cap
node bin/spriteops.mjs plan --mode sprites --instances 4 --active-hours 2 --storage-gb 2 --max-usd 10

# 2. Enforce a strict $0.00 ceiling (returns exit code 3 with --strict)
node bin/spriteops.mjs plan --mode sprites --instances 1 --active-hours 1 --max-usd 0 --strict

# 3. Run snapshot drift & secret-masking audit
node bin/spriteops.mjs snapshot-diff --demo
node bin/spriteops.mjs snapshot-diff --base ./dir-a --target ./dir-b --fail-on high --json

# 4. Evaluate budget guard circuit-breaker
node bin/spriteops.mjs budget-guard --idle-sec 300 --max-usd 5

# 5. Discover & invoke a zero-secret Sprites Connector Gateway call (dry-run or --live inside a Sprite)
node bin/spriteops.mjs connector --provider github --discover --json
node bin/spriteops.mjs connector --provider github --connection-id <conn_id> --gateway v2
node bin/spriteops.mjs connector --provider box --path folders/0/items --gateway v2 --json

# 6. Launch the live HTTP + SSE telemetry dashboard (falls back to $PORT)
node bin/spriteops.mjs serve --host 127.0.0.1 --port 4180
```

---

## Pricing Reference Disclaimer

Cost estimates in `src/constants.mjs` use public reference rates checked in December 2026:

- **Sprites (active compute & storage):** `$0.0385 / vCPU-hour`, `$0.021875 / GB-hour` RAM, `$0.50 / GB-month` hot storage, `$0.02 / GB-month` cold storage.
- **Machines presets:** `shared-cpu-1x` (`256 MB` ≈ `$0.0030/h`, `512 MB` ≈ `$0.0052/h`, `1024 MB` ≈ `$0.0082/h`), `shared-cpu-2x` (`2048 MB` ≈ `$0.0164/h`), `performance-1x` (`2048 MB` ≈ `$0.0430/h`), stopped rootfs / volumes `$0.15 / GB-month`, dedicated IPv4 `$2.00 / month`.

Always confirm exact regional rates and free allowances in your Fly.io billing dashboard before deploying paid workloads.

---

## Deploy to a Fly.io Sprite (`sprites.dev`) or Fly Machine (`fly.toml` included)

Inside a Fly.io Sprite (`sprite create spriteops-agent && sprite console`), clone your repo and launch SpriteOps with live Sprites Connector Gateway calls:

```bash
git clone <YOUR_PUBLIC_REPO_URL> spriteops
cd spriteops
SPRITEOPS_CONNECTOR_LIVE=1 node bin/spriteops.mjs serve --host 0.0.0.0 --port 8080
```

Or deploy the dashboard to Fly Machines using the included `Dockerfile` (`node:22-alpine`, non-root `node` user, `NODE_OPTIONS="--max-old-space-size=192"`), `.dockerignore`, and `fly.toml` (`shared-cpu-1x`, `256mb` RAM, `auto_stop_machines = "stop"`, `min_machines_running = 0`, `kill_signal = "SIGINT"`, `/api/health` check):

```bash
fly launch --copy-config --no-deploy
fly deploy
```

> Env overrides supported natively by the server: `PORT`, `SPRITEOPS_MAX_USD`, `SPRITEOPS_IDLE_THRESHOLD_SEC`, and `SPRITEOPS_CONNECTOR_LIVE=1` (dashboard calls inherit live mode unless explicitly overridden).
> Note: Keep `min_machines_running = 0` so idle machines stop automatically; ideal for staying safely inside Fly.io welcome credits (`$1`) with minimal ongoing exposure. Always verify your account billing threshold first.

---

## Security Architecture

- **Strict CSP:** `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`
- **DOM Safety:** All UI rendering uses `document.createElement` and `textContent` (`0` `innerHTML`, `0` `outerHTML`, `0` `insertAdjacentHTML`, `0` `eval`).
- **Headers:** `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Cross-Origin-Resource-Policy: same-origin`, `Permissions-Policy`.
- **DoS & Path Guards:** Static assets served strictly from an explicit route map; POST bodies capped at `32 KB` with JSON content-type enforcement.

---

## Architecture

```text
bin/spriteops.mjs        CLI entrypoint (init, plan, status, snapshot-diff, budget-guard, serve, demo)
src/constants.mjs        Reference rates, secret patterns, default fleet & snapshot pair
src/planner.mjs          Deterministic Sprites/Machines fleet cost & cap planner
src/snapshotDiff.mjs     SHA-256 snapshot/directory differ with strict env masking
src/budgetGuard.mjs      Deterministic idle sleep, throttle, and HARD_STOP circuit-breaker
src/spritesConnector.mjs Zero-secret Sprites Connector Gateway client (v1/v2)
src/server.mjs           Zero-dependency HTTP + SSE server with strict CSP
public/index.html        CSP-strict dashboard shell
public/style.css         Dark DevTools theme (0 external CDNs)
public/app.js            Safe DOM + SSE client
scripts/verify-and-bench.mjs Syntax, hygiene scan, and real latency/memory benchmark
test/spriteops.test.mjs  Node built-in test runner suite (38 tests, node --test)
Dockerfile / .dockerignore / fly.toml  Hardened 256 MB shared-cpu-1x scale-to-zero deploy config
```

---

## License

MIT — see [LICENSE](./LICENSE).
