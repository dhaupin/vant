# vant-home Pages Functions: setup and bindings

These Pages Functions serve the public APIs under `web/home/functions/`. All configuration lives in the **Cloudflare Pages project settings**, never in a Wrangler file. Bindings arrive from `context.env` at request time; this repo ships no Wrangler config.

## The one-time checklist

### 1. D1 database (status history)

1. In the Cloudflare dashboard, open **Workers and Pages -> D1 -> Create database**. Name it **`vant-pub`**. Closest region is fine. This database stores public status monitor checks and alerts.
2. Open the **vant-home Pages project -> Settings -> Bindings -> Add -> D1 database binding**.
3. Set the variable name to **`DB`** and choose **`vant-pub`**. Save.

That is the whole wiring. Tables create themselves on first read (`ensureSchema`). Twelve owner-named endpoints seed themselves on first read (`seedDefaults`): six Vant surfaces plus six sibling family sites, at defaults version 2. A defaults-version bump inserts only names missing at the bump, so a future bump can restore a default you removed; `endpoint.reset` restores all twelve. To apply the schema through the versioned migration instead, run this from `web/home`:

```bash
npx wrangler d1 migrations apply vant-pub --remote
```

The migration file is `web/home/migrations/0001_status_monitor.sql`. Both paths reach the same schema; neither requires the other.

### 2. `STATUS_ADMIN_KEY` (operator door)

In **Settings -> Variables and Secrets** for Production and Preview, add **`STATUS_ADMIN_KEY`** as type **Secret**. Use a random value of at least 8 characters (`openssl rand -hex 24` works). It guards `POST /api/status/admin` for alert changes, endpoint changes, resets, and forced sweeps. Treat it like a password.

Admin requests authenticate the header key before the body is parsed and read the body through a 16 KiB capped JSON reader; an oversized body answers 413 before touching D1. Endpoint URLs with embedded credentials are refused instead of published in the public summary.

### 3. `STATUS_SWEEP_SECONDS` (optional)

Add as plain **Text**, default `600`. This is the minimum age of a sweep before a public GET of `/api/status/summary` triggers a fresh one. Public GETs cannot hammer the monitored endpoints; the throttle is the guarantee.

### 4. `STATUS_MAX_ENDPOINTS` (optional)

Add as plain **Text**, default `24`. This is the endpoint cost wall. Every cold public GET probes every endpoint, so an unbounded table would let one compromised admin key create an edge-egress hammer. Endpoint adds above the cap return 400 until an endpoint is removed or the cap is raised.

### 5. `VITE_STATUS_LIVE` (build gate)

Set **`VITE_STATUS_LIVE=1`** as a plain build variable only after `DB` and `STATUS_ADMIN_KEY` are live and `/api/status/summary` answers 200. Redeploy. While it is unset, the site hides the Status stop from the menu, drawer, footer, and page walk, and `/status` shows the maintenance line. Vite inlines `VITE_*` values into the public browser bundle, so this name must never hold a private value.

### 6. Sweep cadence

Cloudflare Pages projects have no cron triggers. The Pages dashboard has no "Functions -> Cron triggers" section; Cloudflare provides cron triggers on Workers only. Nothing is misconfigured when that section is absent.

- The scheduled handler (`functions/api/status/scheduled.js`, `onScheduled`) stays in the tree. It runs if the project is moved to Workers and a cron trigger calls it with the same `DB` binding.
- History does not depend on a schedule. Every public GET of `/api/status/summary` runs the throttled sweep when data is cold (`STATUS_SWEEP_SECONDS`, default 600 seconds). Days with no samples render as "no data", never as downtime.
- To force a fixed cadence, point any external scheduler (an uptime pinger, a small Worker with a cron trigger, or a GitHub Actions schedule) at `GET https://<your-project>.pages.dev/api/status/summary` every 10 or more minutes. Each call refreshes cold data through the same throttle. A ready-to-paste GitHub Actions recipe that needs no secrets:

```yaml
name: status sweep ping
on:
  schedule:
    - cron: '*/15 * * * *'
jobs:
  ping:
    runs-on: ubuntu-latest
    steps:
      # Replace <your-project> with your Pages subdomain before committing.
      - run: curl -fsS https://<your-project>.pages.dev/api/status/summary > /dev/null
```

## Route map

| Route | Auth | What it does |
|-------|------|--------------|
| `GET /api/status/summary` | Public | Returns the whole board in one read: overall state, per-endpoint freshest check, 35-day buckets, 30-day uptime, active maintenance alert, and monitor self-freshness. Runs a throttled sweep when data is cold. Without `DB`, answers 503 with the binding fix. |
| `POST /api/status/admin` | `x-admin-key` header or JSON body `key` | Actions: `alert.set` (`message`, `level`), `alert.clear`, `endpoint.add` (`name`, `url`, `kind`, optional `options`), `endpoint.remove` (`target`), `endpoint.reset`, and `check.run`. Returns 503 if no DB or if the admin key is missing or shorter than 8 characters; 403 for a bad key. |
| `GET /api/ailments/check?q=<paste>` | Public | Matches pasted CLI output against the known-issue registry. No bindings, no network, no storage. Returns JSON rows and a receipt. See [the ailments API](../docs/ailments-api.md). |
| `POST /api/ailments/check` | Public, `application/json` body `{ q }` | Same matcher and response as the GET route. Refuses non-JSON requests with a 400 fix line. |
| `ANY /api/status/scheduled` | None | Direct HTTP requests answer 404 `scheduled only`. The `onScheduled` export is for a Workers cron trigger. |

## Honest postures

- **No `DB` binding**: the status routes answer 503 with the exact fix, and the build gate keeps the status board out of the site. The ailments checker route has no binding dependency and still works. Missing data is never faked as downtime.
- **No `STATUS_ADMIN_KEY`, or a key shorter than 8 characters**: the admin door stays closed with 503.
- **Type split**: `STATUS_ADMIN_KEY` is the only Secret in this checklist. `STATUS_SWEEP_SECONDS`, `STATUS_MAX_ENDPOINTS`, and the build variable `VITE_STATUS_LIVE` are plain Text. Never put a private value in any `VITE_*` variable.
- **Schema changes**: schema statements use `CREATE TABLE IF NOT EXISTS`. Add a new `migrations/000N_*.sql` file for a later column or table change; do not edit `0001_status_monitor.sql`.
