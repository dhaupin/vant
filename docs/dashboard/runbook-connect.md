---
version: 0.8.6
permalink: /dashboard/runbook-connect
layout: default
title: "Runbook: Dashboard Connection"
nav_order: 305
description: "Diagnose a Bolete dashboard that cannot reach its pod: properties, tokens, direct addresses, breakers, stale deploys, and the event stream."
---

# Runbook: dashboard connection

Use this runbook when the Bolete dashboard cannot reach a pod, when a page says it is not connected, or when the live board stops updating. Work from the top down. Each step names the expected answer so you can stop at the first real mismatch.

The dashboard has three connection paths:

1. **Edge bridge (default):** the browser calls same-origin `/api/*`; Pages Functions forward to the origin in `VANT_PROPERTY_<ID>_ORIGIN` and attach the seat token server-side.
2. **Direct pod address:** a user enters a pod origin in Onboarding or Settings. The browser calls that origin's `/mcp/exec` and `/mcp/events` directly. The pod's `VANT_MCP_CORS_ORIGINS` must list the dashboard's exact origin, and the pod's TLS rules still apply.
3. **Sealed relay or pod webhook lane:** when relay usage is on and a channel key is bound, the browser seals the call and may fail over to the direct bridge. See [Relay runbook](/vant/dashboard/runbook-relay).

## Quick triage table

| Symptom | Likely cause | First check |
|---------|--------------|-------------|
| Signed-out page shows the lander instead of a module | No live account session and no tab token | Sign in, or use `/onboarding` for a tab-only seat |
| Red property selector says `(not attached)` | Missing or misspelled `VANT_PROPERTY_<ID>_ORIGIN` | `GET /api/properties` |
| `VANT_PROPERTY_<ID>_ORIGIN is not configured` (503) | Env var absent for the active property | Pages project settings, Production and Preview |
| `The pod is not reachable right now` or `E_BRIDGE_UNREACHABLE` (502) | Edge fetch failed: pod down, DNS, TLS, firewall, or the pod answered with a redirect (the bridge and seat checks do not follow redirects) | Pod `/health`, edge egress path, and pod redirect config |
| `The pod paused calls ... (breaker open)` (503) | 5 consecutive upstream failures opened the breaker | Wait 15 seconds, then `GET /api/breakers` and the last error |
| `This page is out of date` | Shell and Functions deploy stamps differ | Reload; compare `GET /api/build` with the page stamp |
| `Your access token was rejected` | Guest token is missing, expired, revoked, or for another pod | Re-issue with `vant guest issue`, bind again |
| `This identity is not allowed to do that` | Token works, but the role or operator seat lacks permission | Role, tool class, or operator seat check |
| `Too many requests just now` (429) | Edge rate limit or pod guest budget tripped | `Retry-After`, then check traffic |
| Live board says the stream is down | SSE blocked, property missing, breaker open, or tap revoked | Stream request in devtools or curl |
| Onboarding direct check says the pod is not reachable or not allowed | Wrong origin, mixed content, CORS, or pod down | Browser network tab and pod `VANT_MCP_CORS_ORIGINS` |

## Step 1: Confirm signed-in state and seat binding

Signed out, most pages render the lander. Only `/onboarding`, `/terms`, `/privacy`, `/status`, and the 404 and error pages are readable without a session. A restored tab token or a valid account session opens the frame.

In the browser, open a signed-in tab and request the session probe for the active property:

```bash
curl -s -i "https://brain.example.com/api/auth/session?p=local" \
  -H "Cookie: bdash_session=<your session cookie>"
```

Expected answers from `functions/api/auth/session.ts`:

- `200` with `{ "role": "admin" | "viewer", "bound": true | false, "operator": true | false }` when the session is live.
- `401` with `{ "error": "E_NO_SESSION" }` when there is no live session.
- `401` with `{ "error": "E_ACCOUNT_DISABLED" }` when the account is disabled.
- `503` with `{ "error": "E_STORE_UNCONFIGURED" }` when `BOLETE_KV` is missing.

If the response is `E_STORE_UNCONFIGURED`, the account layer is not configured. The sign-in panel falls back to a pasted guest token when email or store setup is missing. The browser also treats a pasted token in tab session storage as enough to open modules.

If the response is `401 E_NO_SESSION`, sign in again. If email sign-in is configured, request a code. If `POST /api/auth/request-otp` returns `E_EMAIL_UNCONFIGURED` (503) or `E_STORE_UNCONFIGURED` (503), the UI switches to the pod token option. If this site has no dashboard API (a static-only Pages deploy), `GET /api/auth/session` answers an HTML page or `404`/`405`/`501` and `POST /api/auth/request-otp` answers `405` with no body; the panel shows a standing notice that this site is serving the dashboard without its API and points to the pod token option. See [Auth runbook](/vant/dashboard/runbook-auth).

If `role` is set but `bound` is `false`, the account session is live but has no pod seat for this property. Modules show "Not connected". Open `/onboarding` or `/settings` and bind a guest token or operator seat.

## Step 2: Confirm the property is attached

List the properties the bridge knows:

```bash
curl -s "https://brain.example.com/api/properties"
```

Expected: `200` with `{ "properties": [ { "id": "local", "name": "home pod" } ] }`. Only ids and labels return. Origins never leave the server.

Check the active property in the URL. The query parameter is `?p=<id>`. A property id must match `^[a-z0-9-]{1,40}$`. If `?p=` is absent or invalid, the bridge uses `local`. A property from the URL that is not in the list shows as `(not attached)` in red in the property switcher.

If the property is missing, add the env vars in Pages project settings for both Production and Preview:

```ini
VANT_PROPERTY_LOCAL_ORIGIN=https://home-pod.example.com
VANT_PROPERTY_LOCAL_NAME=home pod
```

The env key is upper-case and hyphens become underscores. Property `prod-eu` uses `VANT_PROPERTY_PROD_EU_ORIGIN`. The label key uses the same upper-case suffix, for example `VANT_PROPERTY_PROD_EU_NAME`. Reload the page after the setting is saved. Each new pair appears without an app code change.

If the active property has no origin, a bridge call answers `503`:

```json
{
  "error": "VANT_PROPERTY_LOCAL_ORIGIN is not configured",
  "hint": "Add this pod address in the Pages project settings."
}
```

The Refusal card titles this "This property is not attached yet".

Wrong property case is a common cause. Check `?p=` in the address bar and the exact env key spelling. Also confirm the env var is set for the environment you opened: a Production URL reads Production settings, and a Preview URL reads Preview settings.

## Step 3: Confirm the pod is up and reachable

On the pod host, check the pod listener and health:

```bash
curl -s "http://127.0.0.1:3457/health"
vant health
```

Expected from the pod's `/health`: JSON with `status: "ok"` or `ok: true`. Port 3457 is the MCP door default, set by `VANT_MCP_PORT`; bind is `VANT_MCP_BIND` and defaults to loopback. `vant mcp` serves the door. `vant headless` serves the MCP door on 3457 and the REST sidecar on 3456: `/health`, `POST /call` (any registered tool), `/bridges` and the registered routes answer there, while `/tools` and `/brain` answer 410 as the retired dups.

If the pod answers locally but the dashboard bridge fails, the edge cannot reach the origin. A failed edge fetch returns `502` with `E_BRIDGE_UNREACHABLE` and logs `bridge.unreachable` in the app audit ledger. Check:

- The origin is reachable from the public internet or from Cloudflare. The deployment guide describes a Cloudflare Tunnel or an allowlist for Cloudflare egress ranges.
- DNS resolves, the TLS certificate is valid, and the hostname and port match the env value.
- A firewall or proxy is not blocking the request.
- The origin has no trailing-path mistake. The bridge appends `/mcp/exec`, `/mcp/tools`, `/health`, or `/mcp/events` to the origin after stripping a trailing slash. If the pod is mounted behind a path prefix, put that prefix in the origin value.
- The origin is HTTPS for remote pods. Use the full scheme, for example `https://pod.example.com`.

At the dashboard, test the forwarded health read while signed in and bound:

```bash
curl -s -i "https://brain.example.com/api/health?p=local" \
  -H "Cookie: bdash_session=<your session cookie>"
```

A healthy forwarded answer carries the pod's health JSON. A missing origin returns 503 with the `VANT_PROPERTY_..._ORIGIN is not configured` message. A failed fetch, or a pod 3xx redirect (never followed), returns 502 `E_BRIDGE_UNREACHABLE`. The pod's own auth or 4xx answer is returned as the upstream status and counts as reachable for the breaker.

## Step 4: Check the direct pod address lane

A user can connect the browser straight to a pod. Onboarding saves the address only after two live checks from the browser: `GET <origin>/health` must return `status: "ok"`, then `GET <origin>/mcp/tools` must return a JSON object with a tools array. An invalid URL, a non-http(s) scheme, a plain `http://` address outside a loopback or private-LAN host, or a failed check leaves the saved address unchanged. The direct call applies the same rule before it sends a token, so a public `http://` address never receives a bearer token in cleartext.

When the direct lane fails, read the exact message from Onboarding or Settings:

- `Enter a valid URL with http:// or https://` or `Use an http:// or https:// address.`: the text is not a valid HTTP origin. Enter the origin only, with no path, query, or fragment.
- `Plain http:// only works for a pod on your local network. Use https:// for any other address.`: a plain `http://` address must be a loopback or private-LAN host. Use `https://` for any public address. Nothing is saved.
- `Something answered, but it is not a Vant pod.`: `/health` did not return `status: "ok"`. The address points at another service or the pod is unhealthy.
- `The pod health check passed, but its action list did not load from this browser.`: `/mcp/tools` failed or did not return a tools array. The pod's `VANT_MCP_CORS_ORIGINS` must list this page's exact origin so the browser can read the tool list; Settings gives the same cause with the knob named. `mcp.requireKey` does not block this read; it gates `/mcp/exec` and `/mcp/events`.
- `This browser cannot reach that address.`: no answer arrived. The pod is down, the address is wrong, or the browser blocked the request.

Two browser rules explain most direct-lane failures:

1. **Mixed content.** An HTTPS dashboard can call `http://localhost` and `http://127.0.0.1`, but it cannot call plain HTTP on another host or LAN address. Use HTTPS for any non-loopback pod, or terminate TLS in front of it.
2. **CORS.** The dashboard is on a different origin from the pod. The pod door allows browser calls only from exact origins listed in `VANT_MCP_CORS_ORIGINS`, comma-separated; an unset or empty list means no browser origin may call the door. Set it on the pod host before starting `vant mcp` or `vant headless`, for example `export VANT_MCP_CORS_ORIGINS=https://brain.creadev.org`, or add the same line to `.env` or persist `mcp.corsOrigins` with `vant config set mcp.corsOrigins https://brain.creadev.org`. A listed origin gets a `204` preflight with `Access-Control-Allow-Origin`; any other origin gets `403 PERMISSION_DENIED` with a hint naming `VANT_MCP_CORS_ORIGINS`; an `OPTIONS` request with no `Origin` gets `405` with `Allow: GET, POST`. `mcp.requireKey` and the guest ledger still gate `/mcp/exec` and `/mcp/events`. The Settings door probe distinguishes a refused CORS read from a dead host: if the host answers an opaque probe, the copy says the pod answered but does not allow this site and names `VANT_MCP_CORS_ORIGINS`; if nothing answers, the copy says it is not reachable.

To clear a direct address, empty the field and run the check. The UI reports `Address cleared. The dashboard will use this site's connection again.` The event stream then returns to the edge bridge at `/api/mcp/events?p=<id>`.

## Step 5: Confirm the guest token or operator seat

A token problem usually shows as `Your access token was rejected` (401 or token wording) or `This identity is not allowed to do that` (403 or permission wording). These are different states. A permission refusal means the token works but its role or seat does not cover the action.

Guest token checks:

- The token must start with `vguest_`. Mint one on the pod host with `vant guest issue --name dashboard` and a role that matches the work, for example `observer` for reads or `human` for write actions.
- On an account session, the server verifies the token against the pod with a safe read before storing it. A pod 401 returns `E_GUEST_REFUSED` (400). A pod that does not answer returns `E_GUEST_VERIFY_FAILED` (503). A missing property origin also returns `E_GUEST_VERIFY_FAILED` (503) and names the missing env var.
- Without an account session, the token stays in the tab's session storage and clears when the tab closes. A full page reload restores it from session storage. It is never logged.
- An expired or revoked token fails as an invalid identity. Revoke with `vant guest revoke <id|name>` and issue a fresh token. A token minted for another brain or pod does not work here.
- A guest token with a role that lacks write or admin tools still reads allowed pages. The dashboard hides or gates actions it cannot perform and shows the typed refusal. It does not fake data.

Operator seat checks:

- Mint with `vant guest seat --name dashboard`. The token starts with `vopcap_`. The default lifetime is 1 hour; the pod allows at most 24 hours.
- Bind it in Settings while signed in as an active admin account. The server verifies it against the pod with `guest_list` before storing it.
- Refusals: `E_OPERATOR_TOKEN_INVALID` (400) for a wrong prefix or shape, `E_NO_SESSION` (401) for no live account session or a session that ends during the pod's token check, `E_FORBIDDEN` (403) for a viewer account, `E_ACCOUNT_DISABLED` (403) for a disabled account, `E_OPERATOR_REFUSED` (400) when the pod rejects the token, and `E_OPERATOR_VERIFY_FAILED` (503) when the pod cannot be checked or the property origin is missing.
- The seat expires, idles out after 30 minutes by default, drops when the account is disabled or loses admin, and is released by `DELETE /api/session?p=<id>`. A later guest bind replaces it. A seat refusal is not a broken connection; mint a new seat and bind it again.
- If the pod answers 403 `E_OPERATOR_TOOL_DENIED`, the seat is valid but the tool is outside the pod's operator allowlist. Use the pod CLI or another authorized path for that tool.

## Step 6: Check the breaker and rate limit

The edge bridge has a per-property circuit breaker in Worker memory. It opens after 5 consecutive failed upstream fetches, stays open for 15 seconds, and then allows one probe. A 4xx answer from the pod counts as reachable and reset the failure count. A full timeout or fetch error counts as a failure.

When the breaker is open, bridge calls return `503` with `E_BRIDGE_BREAKER`. The Refusal card says "The pod keeps refusing: give it a moment" and tells the user to check the last error. The live board or Status page may also show the pause.

Check the edge view:

```bash
curl -s "https://brain.example.com/api/breakers"
```

Expected shape: `{ "breakers": { "<property>": { "fails": 0, "state": "closed" } }, "note": "..." }`. The note states that this is this edge Worker's view and that the pod's own breaker is the source of truth. States are `closed`, `degraded` (failures seen but not open), `half-open` (testing one probe), and `open`.

Recovery:

1. Fix the upstream cause first: pod down, wrong origin, TLS failure, or a rejected token.
2. Wait for the 15 second cooldown, or make one successful call after it to act as the probe.
3. Confirm `fails` returns to 0 and `state` is `closed`. A single successful answer resets the breaker.

The breaker is per Worker isolate. A different isolate can show a different count until it sees traffic. The pod's own circuit breaker and QoS layer are separate and stay authoritative. See [QoS](/vant/operations/qos).

A `429` with `E_EDGE_THROTTLED` is the edge rate limit, not the breaker. The response includes `retryAfterSeconds` and `Retry-After`. The default budget is 120 requests per minute per client IP and scope. The client address is Cloudflare's `CF-Connecting-IP`; a caller-supplied `X-Forwarded-For` is ignored, and requests without the header share one `local` bucket. Scopes include bridge traffic for a property, auth, the session probe (`auth-session`), users, audit, and compliance export. Auth routes share the `auth` scope. A pod's `Retry-After` header rides through the bridge on a refused upstream answer. Wait for the window to roll over or raise `VANT_EDGE_RATE_PER_MIN` deliberately.

A `429` from the pod itself, with `E_GUEST_THROTTLED` or a pod rate code, is the pod's budget. See [Multi-Guest Auth](/vant/security/multi-guest-auth).

## Step 7: Check for a stale deploy

If the whole page shows "This page is out of date" with a Page stamp and a Server stamp, the shell and Functions are from different deploys. The shell compares its build stamp with `GET /api/build` at boot. Verifiable stamps must match. A `dev` or missing stamp is treated as unverifiable and never raises this alarm.

Check the Functions stamp:

```bash
curl -s "https://brain.example.com/api/build"
```

Expected: `{ "stamp": "<16 character stamp>" }` or `{ "stamp": null }` when no stamp is configured. The route is served with `cache-control: no-store`.

Fix:

1. Reload the page. A cached shell usually resolves on a hard reload.
2. If the mismatch stays, check the Pages deployment. The static build and Functions must deploy together from the same commit.
3. Confirm `CF_PAGES_COMMIT_SHA` is present in the Pages runtime, or set `VANT_BUILD_STAMP` to the same value used at build time.
4. Purge a CDN cache in front of the Pages project if one is present.

## Step 8: Check the live board stream

The live board is the only module that needs a long-lived stream. The frame opens one EventSource per active property. Through the edge bridge the URL is `/api/mcp/events?p=<id>`; through a direct pod address it is `<podEndpoint>/mcp/events`. The bridge uses `Accept: text/event-stream`, does not apply `VANT_BRIDGE_TIMEOUT_MS` to the stream, and returns `Cache-Control: no-cache, no-transform`.

Check the stream while signed in and bound, from a terminal that can hold the connection:

```bash
curl -N -s -i "https://brain.example.com/api/mcp/events?p=local" \
  -H "Cookie: bdash_session=<your session cookie>" \
  -H "Accept: text/event-stream"
```

Expected: `200` with `Content-Type: text/event-stream`, then event frames as the pod emits them. If the property origin is missing, the response is 503 with the origin message. If the breaker is open, the response is 503 `E_BRIDGE_BREAKER`. A pod refusal is passed through with the pod's status. The pod caps concurrent taps at 32 and re-checks guest tokens while a stream is open.

Other stream causes:

- The frame only opens a stream when `useDoorOpen()` is true: a pasted token exists, or an account session has a server-bound seat for the active property. After switching properties, the client asks the session probe for the new property. If it has no seat, the board shows not connected and no stream opens.
- Switching the active property clears old events, paused rows, pins, and the open drawer, then reconnects.
- When the pod revokes a guest token mid-stream, it sends a named `tap.revoked` frame. The board marks the stream down and closes the connection. Issue a new token and reconnect.
- If the browser or a proxy blocks EventSource, the board shows the stream as down. Use a network that permits long-lived SSE responses and avoid a proxy that buffers or times out streams.
- Behind a direct pod address, `VANT_MCP_CORS_ORIGINS` must list the dashboard's exact origin for the stream request.

## Step 9: Confirm recovery

Recovery is proven by real answers, not by a page loading:

1. `GET /api/properties` lists the expected property id and label.
2. `GET /api/auth/session?p=<id>` returns `200` with `bound: true` for the seat you expect.
3. The Status page checks for frontend, edge, and pod health pass. The pod's `/health` returns `status: "ok"`.
4. `GET /api/breakers` shows `fails: 0` and `closed` for the property.
5. A read page such as `/agents` or `/status` shows real pod data, not "Not connected".
6. The live board stream reaches `live`, receives events, and does not show the stale-deploy page.
7. `/audit` shows no new `bridge.unreachable` rows and no repeated seat refusals after the fix.

If a step still fails, capture the exact refusal text and code, the active `?p=` value, the response from `/api/properties`, `/api/build`, and `/api/breakers`, and the pod's `/health` answer. See [Incident Response](/vant/operations/incident-response) for escalation and evidence handling.

## Related

- [Dashboard for enterprises](/vant/dashboard/enterprise) - Pages settings and environment variables
- [Auth runbook](/vant/dashboard/runbook-auth) - sign-in, account, and seat failures
- [Relay runbook](/vant/dashboard/runbook-relay) - relay mount and sealed ride failures
- [Dashboard modules](/vant/dashboard/modules) - routes and modules
- [Multi-Guest Auth](/vant/security/multi-guest-auth) - guest roles and operator seats
- [Streams and Upgrades](/vant/security/streams) - event tap contract
- [Deploy](/vant/getting-started/deploy) - tunnel and Pages setup
- [Health](/vant/operations/health) - pod health checks
