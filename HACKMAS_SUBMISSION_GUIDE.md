# Fly.io Hack-mas 2026 — Submission Guide for SpriteOps v1.0.0

## Event Window (Verified Public Info)
- **Hack-mas 2026:** December 26, 2026 → January 1, 2027 (midnight PST).
- **Cash Awards:** `$2,500` Grand Prize (plus trophy) + `$1,500` Second Place + `$1,000` Ugliest Sweater Award, plus stickers for top 100 entries and partner challenges.
- **Official Requirement Reminder:** Entries must be a **personal AI agent built during Hack-mas running on a Fly.io Sprite (`sprites.dev`) and using at least one Sprites connector** (plus a public post tagging `@flydotio` with code link, short demo — video earns bonus points — and 1–2 sentence description).

---

## Honest Readiness Checklist Before Submitting

SpriteOps v1.0.0 is packaged as a **clean, tested, MIT zero-dependency foundation & live telemetry supervisor**. Complete these steps during the official Hack-mas window (`26. 12. 2026` – `01. 01. 2027`) before submitting:

1. **Create a public GitHub repository** and push the clean contents of `SpriteOps_v1.0.0_MIT.zip` (zero secrets, zero private files).
2. **Run local verification & benchmark:**
   ```bash
   npm test
   npm run verify
   ```
3. **Activate live Sprites Connector Gateway (`src/spritesConnector.mjs`):**
   - SpriteOps includes built-in support for `sprite-env connectors find <service>` discovery, `http://sprite.internal/v1/gateway/<provider>/<connection_id>/<path>` (Sprites v2), and `https://api.sprites.dev/v1/gateway/<provider>/<connection_id>/<path>` (Sprites v1) with zero raw secrets inside the Sprite.
   - Connect GitHub, Slack, or Box in your Fly.io org dashboard, then run inside your Sprite with `SPRITEOPS_CONNECTOR_LIVE=1` — dashboard **Call Gateway** requests inherit live mode automatically (optional `connection_id` input included).
4. **Deploy the supervisor dashboard to Fly.io** (`$1` welcome credit safe: `shared-cpu-1x`, `256mb`, `--max-old-space-size=192`, `auto_stop_machines = "stop"`, `min_machines_running = 0`):
   ```bash
   fly launch --copy-config --no-deploy
   fly deploy
   ```
   Remember to stop or destroy any demo machine after judging if you want zero ongoing storage charges.
5. **Demo video LIVE (bonus points):** `https://youtu.be/w378-0hfork` (`60s`, `1080p`, `H.264`, `-14.10 LUFS`).
6. **Publish & submit before Jan 1, 2027 midnight PST** tagging `@flydotio`.

---

## Suggested Short Demo Description (1–2 sentences)

> SpriteOps is a zero-dependency Node.js supervisor for Fly.io Sprites & micro-VM fleets that combines a hard-capped cost planner, a secret-redacting snapshot drift detector, and a live SSE budget circuit-breaker dashboard (`auto-sleep` + `HARD_STOP`). Built with pure ESM, strict CSP, and zero runtime npm dependencies.

## Suggested Social Post Draft

> Built **SpriteOps v1.0.0** for Hack-mas on `@flydotio` — a zero-dependency MIT supervisor for Fly.io Sprites & micro-VM fleets:
> - Hard-capped cost planner (`--max-usd 0` safe dry-run)
> - Snapshot drift diff with strict secret masking (SHA-256 fingerprints only)
> - Live SSE budget guard circuit-breaker (`SLEEP_IDLE` & `HARD_STOP`)
> - Pure Node.js ESM, 0 runtime npm deps, strict CSP
> Code + demo: `<REPO_URL>` | Video: https://youtu.be/w378-0hfork

---

## Security & License Check Before Publishing

- License: **MIT** (`LICENSE` included)
- Runtime npm dependencies: **0**
- Embedded secrets / tokens: **0** (`dry-run` default)
- Local test artifact: `cover_1280x720.png` (captured directly from live local server via Playwright)
