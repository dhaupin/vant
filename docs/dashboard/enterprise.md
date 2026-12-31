---
version: 0.8.6
permalink: /dashboard/enterprise
layout: default
title: Dashboard for Enterprises
nav_order: 303
description: "Deploy and operate the Bolete dashboard on Cloudflare Pages: build settings, environment variables, accounts, operator seats, audit, relay mount, headers, and rollback."
---

# Bolete for enterprises

Bolete is the Vant dashboard in `web/dashboard`. In a production deployment it runs as a Cloudflare Pages project with Pages Functions. The browser holds an account session cookie or a tab-only guest seat, the Pages Functions are the same-origin bridge, and the pod's MCP door remains the authority for every read and write.

This page covers deployment, administration, and operations for a team or enterprise install. For the module map, see [Dashboard modules](/vant/dashboard/modules). For troubleshooting, see [Connection runbook](/vant/dashboard/runbook-connect) and [Auth runbook](/vant/dashboard/runbook-auth).

## Pages project settings

Create one Cloudflare Pages project connected to this repository. The frontend is self-contained under `web/dashboard` with its own lockfile. Use these build settings:

| Setting | Value |
|---------|-------|
| Framework preset | Vite |
| Root directory | `web/dashboard` |
| Install command | `npm ci` |
| Build command | `npm run build` |
| Build output directory | `dist` |
| Node version | 20.19 or newer, below 27 (`engines.node` is `>=20.19.0 <27.0.0`); set `NODE_VERSION=22` if the panel asks |

The build runs `tsc -b --noEmit` and then `vite build`. Pages Functions under `web/dashboard/functions` deploy with the project automatically. The repository ships no Wrangler config, and all bindings and variables live in Pages project settings for both Production and Preview.

Use `npm ci`, not `npm install`, because the app pins exact dependency versions in `package-lock.json`. Do not put private values in `VITE_*` build variables: Vite inlines them into the public browser bundle.

After a build, also run these checks locally before promotion:

```bash
npm --prefix web/dashboard run typecheck
npm --prefix web/dashboard run test
npm --prefix web/dashboard run build
node scripts/scan-leaks.js --dir web/dashboard/dist
node scripts/check-web-headers.js --check
```

## Environment variables and bindings

Set every value in the Pages project settings, not in code. Add them to both Production and Preview. Use type Text for origins, labels, flags, sample addresses, and URLs. Use type Secret for keys, tokens, and salts.

### Pod properties

Each attached pod gets one origin variable and one optional label variable. The property id is lower-case, uses hyphens, and is at most 40 characters. In the env key, hyphens become underscores and the key is upper-case. For example, property `prod-eu` uses `VANT_PROPERTY_PROD_EU_ORIGIN`.

| Name | Required | What it does |
|------|----------|--------------|
| `VANT_PROPERTY_<ID>_ORIGIN` | Yes, one per pod | Pod origin that the bridge forwards to. The origin stays server-side and is never sent to the browser. Use HTTPS for pods outside the local network. |
| `VANT_PROPERTY_<ID>_NAME` | No | Label shown in the property switcher. Defaults to the property id. |

The bridge resolves the active pod from `?p=<id>`. If `?p=` is absent or fails the id rule, the property is `local`. The public `GET /api/properties` route returns only property ids and labels. The bridge reads the env at request time, so each new origin and label pair appears after the deploy or preview reads the updated settings, without an app code change.

The default property id in setup examples is `local`:

```ini
VANT_PROPERTY_LOCAL_ORIGIN=https://home-pod.example.com
VANT_PROPERTY_LOCAL_NAME=home pod
VANT_PROPERTY_WORK_ORIGIN=https://work-pod.example.com
VANT_PROPERTY_WORK_NAME=work pod
```

Make the pod reachable from Cloudflare. The deployment guide describes two paths: a Cloudflare Tunnel to the pod's MCP door on port 3457, or an IP allowlist for Cloudflare egress ranges. Use TLS on the pod origin. The full walkthrough lives in [Deploy](/vant/getting-started/deploy).

### Account store and email sign-in

| Name | Type | What it does |
|------|------|--------------|
| `BOLETE_KV` | KV namespace binding | Stores accounts, OTP rows, sessions, bound pod seats, dashboard display settings, lander content, and the app audit ledger. Without it, account routes return `E_STORE_UNCONFIGURED` (503). |
| `RESEND_API_KEY` | Secret | Resend API key. Used when both this key and `EMAIL_FROM` are set. |
| `EMAIL_FROM` | Text | Verified sender address for Resend, for example `Bolete <signin@your-domain.com>`. |
| `EMAIL_WEBHOOK_URL` | Text | Generic email sender endpoint. Receives JSON `{ to, subject, text }`. Used when Resend is not configured. |
| `EMAIL_WEBHOOK_TOKEN` | Secret | Optional Bearer token for `EMAIL_WEBHOOK_URL`. |
| `VANT_EMAIL_SALT` | Secret | Salt for email hashes and code key hashing. Set a long random value. If unset, the hash is unsalted. |
| `BOLETE_ADMIN_ACCOUNT` | Secret or Text | Pins one email as the deterministic admin. The address is hashed server-side and never returned to the browser. |
| `EMAIL_SUPPORT` | Text | Optional support mailbox. Some refusals and the provider capability line include it as a mailto link. |

Create a KV namespace and bind it to the Pages project as `BOLETE_KV`. When neither email sender is configured, `POST /api/auth/request-otp` returns `E_EMAIL_UNCONFIGURED` (503) and the sign-in panel falls back to a pasted guest token. When `BOLETE_KV` is absent, the same route returns `E_STORE_UNCONFIGURED` (503) and the panel also falls back to the token path. If the project serves only static assets without Pages Functions, `POST /api/auth/request-otp` answers `405` with no body; the sign-in panel shows the standing no-API notice and points to the pod token option.

### Edge, seats, and deploy stamp

| Name | Default | What it does |
|------|---------|--------------|
| `VANT_EDGE_RATE_PER_MIN` | `120` | Per-client-IP, per-scope request budget. The client address is Cloudflare's `CF-Connecting-IP` only; a caller-supplied `X-Forwarded-For` is ignored. Scopes include bridge traffic per property, auth, the session probe and logout (`auth-session`), seat bind and release (`session`), users, audit, compliance export, lander reads and saves (`lander`), dashboard settings (`dashboard-settings`), and relay (`relay`). `forward()` spends the budget before any refusal ledger write, and pre-auth `bridge.refused` rows are written only when the request carried a credential. Exceeding it returns 429 `E_EDGE_THROTTLED` with `retryAfterSeconds` and a `Retry-After` header. The bridge passes a pod's `Retry-After` header through on a refused upstream answer. |
| `VANT_BRIDGE_TIMEOUT_MS` | `10000` | Timeout for non-stream bridge calls. The SSE stream route does not use this timeout. |
| `VANT_OPERATOR_SEAT_TTL_SECONDS` | `3600` | Absolute lifetime of a bound operator seat. |
| `VANT_OPERATOR_SEAT_IDLE_SECONDS` | `1800` | Idle timeout for a bound operator seat. |
| `VANT_BUILD_STAMP` | `CF_PAGES_COMMIT_SHA` | Deploy identity for the shell and `/api/build`. A value that is absent or `dev` is unverifiable and never raises a stale-deploy alarm. |

The edge rate limiter and the per-property circuit breaker live in Worker isolate memory. The breaker opens after 5 consecutive failed upstream fetches, stays open for 15 seconds, then allows one half-open probe with a 10 second probe window. Any upstream answer in the 4xx range counts as a reachable pod and resets the failure count. A full timeout or fetch error counts as a failure. `GET /api/breakers` reports the state and failure count seen by that edge Worker; the pod's own breaker remains the source of truth.

The bridge forwards the caller's `Authorization` header, or the server-bound seat token for the account session, to the pod's `/mcp/exec`, `/mcp/tools`, `/health`, and `/mcp/events` paths. It strips the edge-only `p` and `h` query parameters before forwarding and sets `Content-Type: application/json` on POSTs. Tokens are forwarded upstream and never logged.

### Relay mount

These routes are optional. When `VANT_RELAY_ENABLED` is not `1` or `true`, `GET /api/r/capabilities` and `POST /api/r/relay` return 404. The dashboard-relay flavor is not the standalone `web/relay` app.

| Name | Type | What it does |
|------|------|--------------|
| `VANT_RELAY_ENABLED` | Text | Set to `1` or `true` to mount the gated relay routes. |
| `VANT_RELAY_GATE_KEY` | Secret | HMAC key for the relay lane, at least 16 characters. Mint a 256-bit hex value with `vant relay gate`. Without it, `/api/r/capabilities` reports `gateReady: false` and the relay lane returns 503. |
| `VANT_RELAY_PROVIDER_MODE` | Text | Set to `1` or `true` to add the `provider` capability block. Off omits the key. |
| `VANT_RELAY_PROVIDER_SLOTS` | Text | Advertised install-wide slot count. Default `32`. |
| `VANT_RELAY_PROVIDER_SLOTS_PER_USER` | Text | Advertised per-account slot count. Default `1`. |
| `VANT_RELAY_PROVIDER_GRACE_HOURS` | Text | Advertised reap grace in hours. Default `48`. |
| `VANT_RELAY_POD_ORIGIN` | Text | Declared by the relay contract but unread by the edge routes. Leave it unset. |

Provider mode currently advertises capability data only. The folder mounts no slot or registration API. The env table in `functions/lib/provider.ts` also declares `VANT_RELAY_MAIL_CONNECTORS`, `EMAIL_ADMIN_TO`, `PURELYMAIL_SMTP_USER`, and `PURELYMAIL_SMTP_APP_PASSWORD`; no route in this folder reads them yet, so leave them unset.

The browser relay lane accepts a guest token (`vguest_`) or an operator seat token (`vopcap_`), including a server-bound session seat. It forwards `relay.sync`, `relay.lost`, `relay.call`, `relay.travel`, and `relay.ride` through the pod bridge, and refuses `relay.hop` with an ack carrying `E_RELAY_UNKNOWN_EVENT`, because a hop makes the edge fetch another public origin and needs the signed lane. A `relay.sync` batch is limited to 64 entries; a larger or malformed batch answers `E_RELAY_NEEDS_ENVELOPE` before any door call. A pod HTTP 200 whose `result` carries `isError: true`, `ok: false`, or a truncated marker counts as a refusal: the batch stops and the ack answers `E_RELAY_UPST` with the safe pod code. The relay lane for external senders requires `VANT_RELAY_GATE_KEY` as `X-Signature-256` over the raw body, or a complete sealed payload. A present malformed seal answers 401, and only a validated complete seal is forwarded. The relay lane accepts `relay.hop`, `relay.sync`, `relay.lost`, `relay.call`, and `relay.travel`, and refuses `relay.ride`. The edge holds no channel key; rides open at the pod. Hop targets must be HTTPS origins. Private and metadata IP literals are refused, including IPv4 addresses wrapped in IPv6 forms, and hop targets that answer with a redirect are refused, not followed. The dashboard hop sends `x-relay-forward` HMAC over the hop method, origin, path, and body, matching the solo edge. Localhost, `*.localhost`, and single-label host names are refused before any fetch. Dotted public host names are checked by reachability at fetch time. Request bodies are capped at 1 MiB of UTF-8 bytes and envelopes must fall inside a 10-minute freshness window. A non-POST method on `/api/r/relay` returns 405 `E_METHOD_NOT_ALLOWED`, and a posture-off POST answers a JSON 404 with nosniff and no-referrer headers.

See [Relay](/vant/operations/relay) and the [Relay Playbook](/vant/operations/relay-playbook) for the r/2 contract and the standalone relay.

## Accounts, roles, and seats

The dashboard has its own account layer in `BOLETE_KV`. Dashboard accounts are separate from pod guest identities.

- Sign-in uses an email one-time code. Codes are 6 digits, stored hashed with a per-code salt, valid for 10 minutes, single use, and limited to 5 attempts. A 60 second per-address cooldown applies to requests. A cooldown refusal returns 429 `E_OTP_COOLDOWN` with a `Retry-After` header and `retryAfterSeconds` in the body naming the remaining wait. If delivery fails, the code and cooldown rows are cleared so the user can retry.
- A successful verify creates a server-side session with a 7 day lifetime. The browser holds an opaque `bdash_session` cookie with `HttpOnly`, `Secure`, and `SameSite=Strict`.
- Account identifiers are hashed emails: a SHA-256 over `VANT_EMAIL_SALT`, a colon, and the lower-case email, truncated to 32 hex characters. The UI and API never show the email address.
- Roles are `admin` and `viewer`. The first verified account bootstraps as admin. With `BOLETE_ADMIN_ACCOUNT` set, that email becomes admin on its first verify and an existing viewer with that email is promoted on its next verify. The pinned admin cannot be demoted and cannot be disabled through the UI route (`E_ADMIN_PROTECTED`, 409). Self-disable is refused with `E_SELF_DISABLE` (400).
- Disabling an account ends access at every gate: sign-in, session probe, bridge-bound tokens, and admin routes. Disabling also clears that account's operator seats and records a session cutoff. When the account is enabled again, every session minted at or before that cutoff stays dead, so an old cookie is never revived. The account must sign in again. The Users page is admin-only and lists at most 200 accounts.
- Without `BOLETE_ADMIN_ACCOUNT`, the first verified account wins the bootstrap admin role. There are no atomic KV operations in this store, so two concurrent first verifies resolve last-writer-wins to one admin. Set `BOLETE_ADMIN_ACCOUNT` for a deterministic admin.

A pod seat is separate from the dashboard role. There are two kinds:

- A **guest seat** is a `vguest_` token. On a signed-in account it is verified against the pod with a safe read and stored server-side with the session. Without an account session it stays in this tab's session storage and clears when the tab closes. The bridge also has a raw-token fallback cookie (`vg_session_<property>`) for binds made without an account session; both signed-in and tab-only sign-out call `DELETE /api/session?p=<property>` so that HttpOnly cookie expires.
- State-changing API routes (`/api/mcp/exec`, `/api/session`, `/api/auth/request-otp`, `/api/auth/verify-otp`, `/api/auth/session`, `/api/users/set-status`, `/api/users`, `/api/lander`, `/api/dashboard-settings`, and `/api/r/relay`) require same-origin fetch metadata and JSON when browser headers are present. A cross-origin `Origin`/`Referer` or a cross-site/same-site `Sec-Fetch-Site` answers 403 `E_CROSS_ORIGIN`; a non-JSON POST/PUT/PATCH answers 415 `E_JSON_REQUIRED`. The guard runs before any rate budget, body read, or store access. `/api/mcp/exec` enforces the 1 MiB edge body cap and answers 413 `E_BODY_TOO_LARGE` over the cap. A pod 3xx answer is refused with 502 `E_BRIDGE_UNREACHABLE` instead of being followed; guest and operator seat verification calls also refuse pod redirects and cap the check answer at 1 MiB.
- An **operator seat** is a short-lived `vopcap_` token minted on the pod host with `vant guest seat --name dashboard`. Only an active admin account can bind one, and only after the server verifies it against the pod with a safe `guest_list` call. A bind is never reported as saved if the session ends during that check (401 `E_NO_SESSION`). The token is stored server-side only. It expires after 1 hour and idles out after 30 minutes by default, both tunable with the env vars above. It is released by `DELETE /api/session?p=<id>`, by expiry, by idle timeout, when the account loses admin or is disabled, or when a later guest bind replaces it. A live operator seat takes precedence over a stale carried guest Bearer; an explicit non-guest Bearer still wins.

The pod enforces the operator seat allowlist in `lib/operator-seat.js`. The allowlist covers dashboard lanes such as guest and pairing administration, safe `vant_config_get` keys, brain notes and search, memory, chat, forum, carriers and travelers, market, escrow, teams, consensus, nodes, and some status and workspace tools. Host config writes, sudo, and arbitrary tools are refused with 403 `E_OPERATOR_TOOL_DENIED`. See [Multi-Guest Auth](/vant/security/multi-guest-auth) for guest roles, trust levels, budgets, response caps, tenant isolation, and revocation.

## Audit and observability

The dashboard keeps its own audit ledger in `BOLETE_KV` under the `aud:` prefix. Rows expire after 14 days. Keys are ordered by zero-padded timestamp so listing returns newest first. Rows hold a kind and safe detail only: no emails, no tokens, and no session ids. Reads skip corrupt rows and rows that are not ledger events. A ledger write failure never fails the request it observes. Recorded kinds cover OTP requests, cooldowns, verifies, failures and burns, session creation and destruction, account disable and activate, seat binds, refusals and releases, bridge refusals, and bridge unreachable events.

`GET /api/audit?limit=N` is admin-only. `limit` is clamped to 1 to 200 and defaults to 50. The Audit page also shows edge breaker states and the pod audit ledger through `vant_audit_list`.

Operator surfaces:

- `GET /api/build` is public and returns the Functions deploy stamp. It is never cached.
- `GET /api/properties` is public and lists property ids and labels.
- `GET /api/breakers` is public and reports this edge Worker's per-property breaker state and failure counts.
- `GET /api/health?p=<id>` forwards the pod's `/health` through the bridge.
- The `/status` page is public, works signed out, and checks frontend, edge, and pod checks; a card fails unless its check succeeds.
- On the pod host, run `vant health` for the pod's own checks. See [Health](/vant/operations/health).

## Deploy stamp and stale deploy state

The shell bakes a stamp at build time from `VANT_BUILD_STAMP`, then `CF_PAGES_COMMIT_SHA`, else `dev`. Every bridge call carries the stamp as `?h=`. At boot the shell compares its stamp with `GET /api/build`. When both sides carry verifiable stamps and they differ, the app renders the stale-deploy page with "This page is out of date", both stamps, and a reload button. A `dev` or missing stamp is treated as unverifiable and never raises a false alarm. The Functions route sends `cache-control: no-store` so a cached answer cannot hide drift.

The shell and Functions must deploy together. A mismatch usually means a CDN or browser cache pinned one half of a deploy. Reload to load a matching pair.

## Headers and browser policy

`web/dashboard/public/_headers` applies to the built HTML, JavaScript, and CSS. Pages does not apply `_headers` to Functions responses, so `/api/*` routes keep their own posture in code. The relay routes set `x-content-type-options: nosniff` and `referrer-policy: no-referrer` on their JSON responses.

The shipped header file sets:

- `X-Frame-Options: DENY`
- `X-Content-Type-Options: nosniff`
- `Referrer-Policy: strict-origin-when-cross-origin`
- `Permissions-Policy` with camera, microphone, geolocation, payment, and usb disabled
- `Cross-Origin-Opener-Policy: same-origin`
- Enforcing `Content-Security-Policy` with `default-src 'self'`, `script-src 'self'`, `style-src 'self' 'unsafe-inline'`, `img-src 'self' data: https: http:`, `font-src 'self' data:`, `connect-src 'self' https: http:`, `frame-ancestors 'none'`, `base-uri 'none'`, `form-action 'self'`, and `object-src 'none'`. The enforcing script rule is the XSS backstop for the lander's owner-authored HTML lane; `connect-src` permits the operator-entered pod endpoint and EventSource origins over HTTPS or HTTP, and `img-src` permits the remote HTTP(S) images the lander sanitizer allows, while still blocking inline scripts and event handlers.
- Immutable one-year caching for `/assets/*`

The policy stays enforcing. If deploy policy needs a narrower `connect-src`, keep the operator-entered pod origins in it instead of reverting to `Content-Security-Policy-Report-Only`.

HSTS is not set in the header file. A Cloudflare zone-level HSTS rule owns it, because two `Strict-Transport-Security` headers on one response make browsers ignore both. See [Web Frontend Headers](/vant/operations/web-headers).

## Security checklist

- Bind `BOLETE_KV` and set `VANT_EMAIL_SALT` to a long random secret.
- Set `BOLETE_ADMIN_ACCOUNT` to the operator email so the admin role is deterministic and protected from disable.
- Set `RESEND_API_KEY` and `EMAIL_FROM`, or `EMAIL_WEBHOOK_URL`, so sign-in does not fall back to token paste. Set `EMAIL_WEBHOOK_TOKEN` if the webhook requires a Bearer token.
- Expose each pod behind TLS. Prefer a Cloudflare Tunnel or a narrow IP allowlist for edge fetches. Keep pod binds loopback unless a reverse proxy fronts them.
- Keep `mcp.requireKey` and the pod's own guest, Vault, and door settings on. The dashboard is a client of the pod door, not a replacement for its gates.
- Mint operator seats only when needed. Use `vant guest seat` with a short lifetime and release the seat when finished. Prefer viewer accounts for people who only need reads.
- If you enable the relay mount, set `VANT_RELAY_GATE_KEY` as a Secret. Off is the fail-closed default. A relay request without a valid signature or sealed payload is refused.
- Review `/audit` and `/users` regularly. Disable unused accounts. Disabling clears their operator seats.
- Do not use `VITE_*` for any private value. Never paste tokens or keys into code, a repository file, or the browser console.
- Run `node scripts/check-web-headers.js --check` in CI or before promotion. After any CSP change, check the browser console and Pages logs for CSP violations.
- Keep the pod and the dashboard on matching, supported versions. Use `vant health` on the pod and the `/status` page in the dashboard after each change.

## Upgrade and rollback

The dashboard deploys as static assets plus Pages Functions in one Pages project. To upgrade, merge the new commit and let Pages build and deploy both halves. Verify:

1. `GET /api/build` returns the new stamp.
2. Reload a signed-in page and confirm the stale-deploy page does not appear.
3. Run the Status page checks and one read page on each attached property.
4. Check `GET /api/properties` for every expected property.
5. Check `/audit` for no new `bridge.unreachable` or unexpected seat refusals.

To roll back, redeploy a known-good commit from the Pages project. The static build and Functions deploy together, and the deploy stamp changes with them. Reload open clients after the rollback so their shell and `/api/build` agree.

Schema changes in `BOLETE_KV` are bounded to the documented keys: `acct:`, `code:`, `throttle:`, `sess:`, `meta:bootstrap-admin`, `aud:`, `lander:content`, and `dashboard:settings`. Missing or corrupt rows are read as defaults or skipped (a corrupt OTP row counts as expired and a corrupt session row as no session), not repaired by guesswork. Sessions and OTP rows carry native TTLs, and the audit ledger ages out after 14 days.

## Related

- [Dashboard modules](/vant/dashboard/modules) - every page, route, and data source
- [Connection runbook](/vant/dashboard/runbook-connect) - property, pod, breaker, and stream triage
- [Auth runbook](/vant/dashboard/runbook-auth) - OTP, session, account, and operator seat triage
- [Relay runbook](/vant/dashboard/runbook-relay) - relay mount and sealed ride triage
- [Multi-Guest Auth](/vant/security/multi-guest-auth) - pod guest and operator seat rules
- [Streams and Upgrades](/vant/security/streams) - the pod event tap contract
- [Deploy](/vant/getting-started/deploy) - Pages setup walkthrough
- [Web Frontend Headers](/vant/operations/web-headers) - the header gate
- [Health](/vant/operations/health) - pod health checks
