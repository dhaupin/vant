# functions/: the Pages Worker bridge

This folder ships the Cloudflare Pages **Worker functions** that make the dashboard same-origin with the pod bridge. All routes are `/api/*` on the dashboard's own Pages host. The pod remains the authority for pod data, permissions, and policy.

## Route map

Every route answers a wrong method with 405 JSON `{ "error": "E_METHOD_NOT_ALLOWED", "allow": "<methods>" }` and an `Allow` header. An unknown `/api/*` path answers 404 JSON `{ "error": "E_NOT_FOUND" }` from the `api/[[path]].ts` catch-all. A mistyped method or path never falls through to the SPA HTML.

### Bridge routes

| Route | Auth | What it does |
|-------|------|--------------|
| `POST /api/mcp/exec` | Required: pod token from the session, a guest Bearer token, or the bound session cookie | Forwards the JSON body to the pod's `POST /mcp/exec` and returns its answer. A request with no resolvable token answers 401 `E_BRIDGE_NO_TOKEN` before any origin lookup, budget spend, or fetch. |
| `GET /api/mcp/events` | Required: same token resolution; the HttpOnly session cookie is enough | Forwards the pod's SSE stream (`GET /mcp/events`). A request with no resolvable token answers 401 `E_BRIDGE_NO_TOKEN` before any origin lookup or fetch. The fixed upstream timeout does not apply to the stream. |
| `GET /api/mcp/tools` | Same token resolution | Forwards to the pod's `GET /tools`. |
| `GET /api/health` | Same token resolution | Forwards to the pod's `GET /health`. |
| `GET /api/build` | Public | Returns `{ stamp }` from `VANT_BUILD_STAMP`, then `CF_PAGES_COMMIT_SHA`, or `null`. Never cached. |
| `GET /api/breakers` | Public | Returns this edge Worker's per-property breaker states and failure counts. The pod's own breaker remains the source of truth. |
| `GET /api/properties` | Public | Lists configured property `id` and `name` values from `VANT_PROPERTY_<ID>_ORIGIN` and optional `_NAME` variables. Origins never leave the server. |

The bridge resolves the property from `?p=<id>` (default `local`) and looks up `VANT_PROPERTY_<ID>_ORIGIN`. The upstream path keeps other query parameters but strips `p` and `h`. The bridge forwards the caller's `Authorization` value or uses the server-side bound token. It sets `Content-Type: application/json` on POSTs so the pod accepts the body. `VANT_EDGE_RATE_PER_MIN` (default 120) limits requests per client IP and scope. The client address is Cloudflare's `CF-Connecting-IP` only; `X-Forwarded-For` is never read, and a request without the header shares the `local` bucket. Translated relay and browser-lane door calls carry the caller's address into the same budget. `VANT_BRIDGE_TIMEOUT_MS` (default 10000) bounds non-stream upstream calls. A pod's `Retry-After` header is passed through on the response. A per-property breaker opens after 5 consecutive failures for 15 seconds, then allows a half-open probe; 4xx answers count as a reachable pod. JSON request bodies are capped at 1 MiB of UTF-8 bytes: a declared `Content-Length` over the cap is refused early, a streamed body is cancelled when it crosses the cap, and the answer is 413 `E_BODY_TOO_LARGE`. JSON answers from the edge carry `Cache-Control: no-store`. Tokens that ride an Authorization header must be printable non-space ASCII of at most 512 characters; a malformed token cookie or Bearer value means no credential, never a thrown 500.

### Compliance evidence routes

These routes serve the read-only adapter proof (ADR 0011, contract `vant-adapters/1`). The pod remains the authority for data, permissions, policy, and audit. Packs are declarative data in `compliance-packs/`; a bundled copy with a `.sha256` pin ships as `functions/lib/compliance-packs.json` and is refreshed with `node compliance-packs/sync.mjs`.

| Route | Auth | What it does |
|-------|------|--------------|
| `GET /api/compliance` | Public | Lists installed declarative packs, their controls and standard mapping, and the read-only adapter capabilities. Never returns pod origins, tokens, or secrets. |
| `GET /api/compliance/export?pack=<id>&p=<id>` | Pod token or bound seat, like the bridge routes | Runs only the pack's allow-listed read-only evidence queries through the pod's `/mcp/exec` endpoint with the resolved pod token. Enforces the edge rate limit, the per-property breaker, the query cap (8), the response cap (64 KiB), the 8 second timeout, and the read-only tool allowlist. Returns a self-attested export with a `sha256:` digest over canonical JSON and `Cache-Control: no-store`. Failures are typed refusals. A returned pod refusal (`isError`, `ok: false`, or a response-cap marker) fails closed as `E_ADAPTER_UPSTREAM_REFUSED` instead of counting as evidence; a pod 401 names 401 and tells the operator to bind a seat again; the detail includes the pod's safe reason code (for example `E_GUEST_ADMIN`) when the pod sends one and never its free text. GET only; never writes policy. Typed refusals: `E_ADAPTER_PROPERTY_INVALID` 400, `E_PACK_ID_INVALID` 400, `E_PACK_UNKNOWN` 404, `E_ADAPTER_PROPERTY_UNCONFIGURED` 503, `E_ADAPTER_NO_TOKEN` 401, `E_BRIDGE_BREAKER` 503, `E_PACK_SHAPE` 500, `E_ADAPTER_UPSTREAM_REFUSED` 403, `E_ADAPTER_UPSTREAM_ERROR` 502, `E_ADAPTER_UPSTREAM_SHAPE` 502, `E_ADAPTER_RESPONSE_TOO_LARGE` 502, `E_ADAPTER_UNREACHABLE` 502. |

### Dashboard account and session routes

The account layer uses the `BOLETE_KV` binding. Missing bindings or settings return typed errors, never fake successes. The first verified account bootstraps as admin; later accounts are viewers. `BOLETE_ADMIN_ACCOUNT` pins a deterministic admin instead of relying on that race.

| Route | Auth | What it does |
|-------|------|--------------|
| `POST /api/auth/request-otp` | Public, with the edge rate limit | Takes `{ email }`. Mints a 6-digit single-use code hashed with a per-code salt, valid for 10 minutes, with a 60-second per-address cooldown. Sends it through Resend or the email webhook; a Resend refusal names only the HTTP status, never the provider body. Errors: `E_BAD_BODY` 400, `E_BODY_TOO_LARGE` 413, `E_EMAIL_INVALID` 400, `E_OTP_COOLDOWN` 429 (with `Retry-After` and `retryAfterSeconds` naming the remaining wait), `E_STORE_UNCONFIGURED` / `E_EMAIL_UNCONFIGURED` 503, `E_EMAIL_DELIVERY` 502. |
| `POST /api/auth/verify-otp` | Public, with the edge rate limit | Takes `{ email, code }`. Single-use verify with 5 attempts; too many wrong tries burn the code. Success sets the HttpOnly `bdash_session` cookie and creates or promotes the account. Errors include `E_OTP_MISMATCH`, `E_OTP_BURNED`, `E_OTP_EXPIRED`, `E_ACCOUNT_DISABLED`. |
| `GET /api/auth/session?p=<id>` | Account session cookie | Returns `{ role, bound, operator }` for the live session and named property, or 401 `E_NO_SESSION`. A disabled account gets 401 `E_ACCOUNT_DISABLED`; no KV binding gets 503 `E_STORE_UNCONFIGURED`. |
| `DELETE /api/auth/session` | Account session cookie if present | Destroys the server-side session and clears the cookie. An empty or expired session still answers `{ ok: true }`. |
| `POST /api/session?p=<id>` | Account session for server-side binding; otherwise the raw-token fallback | Spends the per-IP `session` edge budget before any store read or pod check. Takes `{ token }` for a `vguest_` token. With a live account session, stores the token server-side and returns `{ ok: true, bound: true }`. Without an account session, sets the `vg_session_<property>` HttpOnly cookie and returns `bound: false`. With `{ token, seat: "operator" }`, an active admin session binds a short-lived `vopcap_` token minted by `vant guest seat`; the Worker verifies it against the pod with a safe `guest_list` read first. Wrong prefixes, viewers, missing sessions, stale seats, and disabled accounts refuse with typed codes (`E_OPERATOR_TOKEN_INVALID`, `E_OPERATOR_REFUSED`, `E_OPERATOR_VERIFY_FAILED`, `E_FORBIDDEN`, `E_NO_SESSION`, `E_ACCOUNT_DISABLED`). A bind is never reported as saved if the session ended during the pod check (401 `E_NO_SESSION`). A later guest bind clears the operator seat. |
| `DELETE /api/session?p=<id>` | Account session if present | Releases the bound seat (guest or operator) for that property and clears the raw-token cookie. Operator seats also expire after 1 hour, idle out after 30 minutes, drop when the account is disabled, and clear when the account is no longer admin. |
| `GET /api/dashboard-settings?p=<id>` | Public read | Returns `{ settings: { showPrivateModels } }`. Missing or corrupt rows read as `false`. Without `BOLETE_KV`, returns defaults plus `E_STORE_UNCONFIGURED`. |
| `PUT /api/dashboard-settings?p=<id>` | Admin account plus active operator seat for that property | Saves `{ showPrivateModels: boolean }` and returns `{ ok: true, settings }`. Refuses typed with `E_OPERATOR_SEAT_REQUIRED` (403), `E_DASHBOARD_SETTINGS_SHAPE` (400), or the admin gate's 401/403/503. This is a display policy only; the pod door still gates storage and tmp access. |
| `GET /api/audit?limit=50` | Admin account | Reads this dashboard's own audit ledger. `limit` is clamped to 1-200. Returns `{ events, prefix, count }`. Errors: 401/403/503 from the admin gate. |
| `GET /api/users` | Admin account | Returns the dashboard account roster `{ users, count }` with `{ emailHash, role, status, created }`, newest first, capped at 200. |
| `POST /api/users/set-status` | Admin account | Takes `{ emailHash, status: "active" \| "disabled" }`. Disabled accounts fail at every gate through `accountActive()`. A disable records a session cutoff, so sessions minted at or before it stay dead after re-enable. Self-disable is refused (`E_SELF_DISABLE`); disabling the pinned admin is refused (`E_ADMIN_PROTECTED`). `POST /api/users` delegates to the same handler. |
| `GET /api/lander` | Public | Returns `{ custom: null }` or `{ custom: { html, md } }` for the signed-out page. Without KV, returns `{ custom: null, error: "E_STORE_UNCONFIGURED" }`. |
| `PUT /api/lander` | Admin account | Saves `{ html?, md? }`. HTML is cleaned at write; each block is capped at 12,000 characters. Returns typed `E_LANDER_*` refusals. |
| `DELETE /api/lander` | Admin account | Removes custom lander content and restores the built-in page. |

### Optional relay mount

These routes exist only when `VANT_RELAY_ENABLED` is `1` or `true`. They are the dashboard-relay flavor of the r/2 contract, not the standalone `web/relay` app.

| Route | Auth | What it does |
|-------|------|--------------|
| `GET /api/r/capabilities` | Public, same origin | Returns the public capability shape for the `dashboard-relay` flavor, plus a `provider` block when provider mode is on. Returns 404 when the relay is off. If enabled without a gate key it still reports `gateReady: false`. |
| `POST /api/r/relay` | Browser seat token (no signature header) or the relay gate (`X-Signature-256` over the raw body, or a complete sealed payload) | Spends the per-IP `relay` edge budget before any body read or hop fetch. Browser lane: accepts a guest or operator seat token from `Authorization`, the bound session cookie, or the fallback property cookie, and forwards `relay.sync`, `relay.lost`, `relay.call`, `relay.travel`, and `relay.ride` through the pod bridge; refuses `relay.hop` with an ack carrying `E_RELAY_UNKNOWN_EVENT`. Relay lane: requires `VANT_RELAY_GATE_KEY`; accepts `relay.hop`, `relay.sync`, `relay.lost`, `relay.call`, and `relay.travel`, and refuses `relay.ride`. Hop frames carry `{ origin, path, ct }` with an AES-256-GCM envelope, an https-only origin, private and metadata IP-literal refusal (including IPv4 addresses wrapped in IPv6 literals), and a 10-minute freshness window. A hop target that answers with a redirect is refused, not followed; a hop fetch failure returns a fixed sentence with no fetch detail. Body cap is 1 MiB of UTF-8 bytes. A non-POST method answers 405 `E_METHOD_NOT_ALLOWED` with `allow: POST`. |

## Environment variables and bindings

All values are set in Pages project settings for both Production and Preview.

### Pod and account setup

| Name | Type | What it does |
|------|------|--------------|
| `VANT_PROPERTY_<ID>_ORIGIN` | Text, required per pod | Pod origin for a property. `VANT_PROPERTY_WORK_ORIGIN` maps to `?p=work`. |
| `VANT_PROPERTY_<ID>_NAME` | Text, optional | Label shown in the property switcher. Defaults to the property id. |
| `BOLETE_KV` | KV namespace binding | Accounts, sessions, binding tokens, dashboard settings, lander content, and this dashboard's audit ledger. |
| `RESEND_API_KEY` | Secret | First-party Resend sender key. Uses plain `fetch`, no SDK. Pair with `EMAIL_FROM`. |
| `EMAIL_FROM` | Text | Verified sender address for Resend. |
| `EMAIL_WEBHOOK_URL` | Text, optional | Generic email sender endpoint. Receives JSON `{ to, subject, text }`. |
| `EMAIL_WEBHOOK_TOKEN` | Secret, optional | Bearer token for `EMAIL_WEBHOOK_URL`. |
| `VANT_EMAIL_SALT` | Secret, recommended | Salt for email and code hashes. Unset means an unsalted hash; set a long random value. |
| `BOLETE_ADMIN_ACCOUNT` | Text or Secret, optional | Pins one email as admin. The account is promoted on its next verify and cannot be disabled through the UI route. |
| `EMAIL_SUPPORT` | Text, optional | Support mailbox added to some refusal messages and the provider capability line. |

### Edge, seats, and deploy stamp

| Name | Default | What it does |
|------|---------|--------------|
| `VANT_EDGE_RATE_PER_MIN` | `120` | Per-client-IP and per-scope edge request budget. Must be a positive integer; other values fall back to `120`. Scopes include `auth`, `auth-session` (the session probe), `session` (seat bind and release), `users`, `audit`, `lander`, `dashboard-settings`, `relay`, and `compliance-export`. Each scope is checked before the route's work. |
| `VANT_BRIDGE_TIMEOUT_MS` | `10000` | Upstream timeout for non-stream bridge calls. |
| `VANT_OPERATOR_SEAT_TTL_SECONDS` | `3600` | Absolute lifetime of a bound operator seat. |
| `VANT_OPERATOR_SEAT_IDLE_SECONDS` | `1800` | Idle timeout for a bound operator seat. |
| `VANT_BUILD_STAMP` | `CF_PAGES_COMMIT_SHA` | Deploy identity compared between the shell and `GET /api/build`. An unset or `dev` value is treated as unverifiable, so a dev build never raises a stale-deploy alarm. |

### Relay mount

| Name | Type | What it does |
|------|------|--------------|
| `VANT_RELAY_ENABLED` | Text, optional | Set to `1` or `true` to mount `/api/r/capabilities` and `/api/r/relay`. Off means the routes answer 404. |
| `VANT_RELAY_GATE_KEY` | Secret, required for the relay lane | Shared HMAC key for relay requests. Must be at least 16 characters; mint a 256-bit hex value with `vant relay gate`. Without it, the relay lane refuses with 503 and capabilities reports `gateReady: false`. |
| `VANT_RELAY_PROVIDER_MODE` | Text, optional | Set to `1` or `true` to add the `provider` block to `/api/r/capabilities`. Off omits the key entirely. |
| `VANT_RELAY_PROVIDER_SLOTS` | Text, optional | Advertised install-wide slot count. Default `32`. |
| `VANT_RELAY_PROVIDER_SLOTS_PER_USER` | Text, optional | Advertised per-account slot count. Default `1`. |
| `VANT_RELAY_PROVIDER_GRACE_HOURS` | Text, optional | Advertised reap grace in hours. Default `48`. |

Provider mode currently reports capability data only; this folder mounts no slot or registration API. The `storeReady` field reflects whether `BOLETE_KV` is attached with the methods the store needs (`get`, `put`, `delete`, `list`). The env table in `lib/provider.ts` also declares `VANT_RELAY_MAIL_CONNECTORS`, `EMAIL_ADMIN_TO`, `PURELYMAIL_SMTP_USER`, and `PURELYMAIL_SMTP_APP_PASSWORD`. No route in this folder reads them yet; leave them unset.

## Store rules

- Bindings and settings live in Pages settings only. The repo ships no Wrangler file. Missing pieces return typed states (503), never fake successes.
- Tokens bound to an account session live on the server side only. The browser holds the opaque session id in an HttpOnly cookie. Tokens are forwarded upstream and never logged.
- Ledger rows contain a kind and safe detail only: no emails, tokens, or session ids. Reads skip corrupt rows and any row under the audit prefix that is not a ledger event. Writes are best-effort by design; a ledger failure never fails the request it observes. Rows expire after two weeks in KV. The compliance adapter records `adapter.export` and `adapter.refused` rows with the pack id, property id, status, and code only.
- An active bound operator seat wins over an old tab's guest token. A later guest bind clears the operator seat. Viewer accounts never see operator controls, and the server enforces the same rule.
- No atomic KV operations exist in this shape. When `BOLETE_ADMIN_ACCOUNT` is unset, concurrent first verifies resolve last-writer-wins to one bootstrap admin, as stated in the PRD. Set `BOLETE_ADMIN_ACCOUNT` for a deterministic admin.

## Deployment state

These functions require a real Pages project with property origins in Pages settings. Until the project is configured, the frontend renders honest offline and disconnected states instead of fake data.
