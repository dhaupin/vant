---
version: 0.8.6
permalink: /dashboard/runbook-auth
layout: default
title: "Runbook: Dashboard Sign-in and Seats"
nav_order: 306
description: Fix dashboard sign-in, account, guest token, and operator seat problems on Bolete, using the typed errors the Pages functions return.
---

# Runbook: Dashboard sign-in and seats

This runbook covers the dashboard's own account layer and pod seats. It does not cover the pod's login or sudo rules. For those, read [Multi-Guest Auth](/vant/security/multi-guest-auth) and [Sudo and Escalation](/vant/essential/sudo). For connection failures before sign-in, read [Dashboard Runbook: Connection](/vant/dashboard/runbook-connect).

The dashboard has two separate identity layers:

- A **dashboard account** signs in with an email one-time code. It has a role, `admin` or `viewer`. The server stores a `bsess_` session and sends the browser an HttpOnly `bdash_session` cookie for 7 days.
- A **pod seat** is a `vguest_` guest token or a shorter-lived `vopcap_` operator seat token. A signed-in account can keep a seat on the server, bound to the account session. A signed-out visitor can keep a seat in a single tab only.

The app audit ledger records auth outcomes without emails, tokens, or session ids. You can read it on the `/audit` page as an admin.

## Quick triage

| Symptom | Likely cause | First action |
|---------|--------------|--------------|
| Sign-in page says email sign-in is not configured, or `/api/auth/session` returns 503 `E_STORE_UNCONFIGURED` | `BOLETE_KV` binding is missing | Bind a KV namespace as `BOLETE_KV` in Pages settings for Production and Preview, then redeploy |
| Sign-in panel says this site is serving the dashboard without its API, or `POST /api/auth/request-otp` returns `405` with no body | Static-only Pages deploy has no dashboard API | Deploy the dashboard Pages Functions, or use the pod token option for a tab-only seat |
| Code request returns 503 `E_EMAIL_UNCONFIGURED` | No sender is set | Set `RESEND_API_KEY` and `EMAIL_FROM`, or set `EMAIL_WEBHOOK_URL` |
| Code request returns 502 `E_EMAIL_DELIVERY` | Sender refused or is unreachable | Check the Resend key and verified sender, or check the webhook endpoint and token |
| Code request returns 429 `E_OTP_COOLDOWN` | A code was sent to this address in the last 60 seconds | Wait one minute, then request again |
| Code verify returns 401 `E_OTP_EXPIRED` | The 10 minute code expired or a newer code replaced it | Request a new code |
| Code verify returns 401 `E_OTP_BURNED` | Five wrong tries burned the code | Request a new code |
| Code verify returns 403 `E_ACCOUNT_DISABLED` | An admin disabled the account | An admin enables it on `/users` |
| Admin page returns 403 `E_FORBIDDEN` | Account role is `viewer` | Promote the account with `BOLETE_ADMIN_ACCOUNT` and sign in again, or use the admin account |
| Binding a `vopcap_` token returns 400 `E_OPERATOR_TOKEN_INVALID` | Wrong token prefix or malformed token | Mint a new token with `vant guest seat --name <name>` |
| Binding returns 403 `E_FORBIDDEN` | Signed-in account is not an admin | Sign in as an admin account |
| Binding returns 400 `E_OPERATOR_REFUSED` | Pod refused the seat token | Mint a fresh token with `vant guest seat`, then bind it |
| Binding returns 503 `E_OPERATOR_VERIFY_FAILED` | Pod is unreachable, or the property origin is not set | Check `VANT_PROPERTY_<ID>_ORIGIN` and that the pod door is running |
| Admin actions say the operator seat expired or are refused | Seat expired after 1 hour, idled out after 30 minutes, or was released | Bind a fresh `vopcap_` token in Settings |
| Guest token bind returns 400 `E_GUEST_REFUSED` | Pod rejected the token | Issue a new token with `vant guest issue --name <name>` |
| Guest token bind returns 503 `E_GUEST_VERIFY_FAILED` | Pod unreachable, or property origin missing | Check the property origin and pod health |
| Sign-in loop or cookie missing | Page is not served over HTTPS, or the browser blocks the cookie | Serve the dashboard over HTTPS and allow the `bdash_session` cookie |

## Required setup in Pages settings

These values live in the Cloudflare Pages project settings, never in tracked code. Set them for both Production and Preview.

| Name | Required for | Notes |
|------|--------------|-------|
| `BOLETE_KV` | Accounts, sessions, seats, dashboard settings, lander content, app audit | KV namespace binding |
| `VANT_PROPERTY_<ID>_ORIGIN` | Every pod property | Example: `VANT_PROPERTY_WORK_ORIGIN` maps to `?p=work` |
| `VANT_PROPERTY_<ID>_NAME` | Optional | Label in the property switcher |
| `RESEND_API_KEY` and `EMAIL_FROM` | Email code sign-in through Resend | Set both |
| `EMAIL_WEBHOOK_URL` and optional `EMAIL_WEBHOOK_TOKEN` | Plain webhook email sender | Used only when Resend is not configured |
| `VANT_EMAIL_SALT` | Recommended | Long random salt for email and code hashes. Unset means an unsalted hash |
| `BOLETE_ADMIN_ACCOUNT` | Recommended | Pins one email as admin. Shape-checked when used |
| `EMAIL_SUPPORT` | Optional | Support mailbox added to the disabled-account message |
| `VANT_EDGE_RATE_PER_MIN` | Optional | Edge budget per client IP and scope. Default 120 |
| `VANT_OPERATOR_SEAT_TTL_SECONDS` | Optional | Absolute operator seat life. Default 3600 |
| `VANT_OPERATOR_SEAT_IDLE_SECONDS` | Optional | Operator seat idle limit. Default 1800 |

Without `BOLETE_KV`, account routes return 503 `E_STORE_UNCONFIGURED`. The login panel then falls back to a pasted guest token. Without an email sender, code sign-in returns 503 `E_EMAIL_UNCONFIGURED`. On a static-only Pages deploy with no dashboard API, `GET /api/auth/session` answers an HTML page or `404`/`405`/`501`; the sign-in panel shows a standing notice that the site is serving the dashboard without its API and points to the pod token option.

## Sign-in code behavior

`POST /api/auth/request-otp` takes `{ email }`. It returns a 6 digit single-use code valid for 10 minutes. The code is stored hashed with a per-code salt. The address has a 60 second cooldown. A failed send releases the code and cooldown, so the user can retry at once. Auth request bodies are capped at 1 MiB of UTF-8 bytes.

Common request errors:

- `E_BAD_BODY` 400: body is not JSON with an `email` string.
- `E_BODY_TOO_LARGE` 413: the request body is over 1 MiB.
- `E_EMAIL_INVALID` 400: address shape failed.
- `E_OTP_COOLDOWN` 429: a code was sent to this address within 60 seconds. The answer carries a `Retry-After` header and `retryAfterSeconds` in the body naming the remaining wait.
- `E_STORE_UNCONFIGURED` 503: `BOLETE_KV` is missing.
- `E_EMAIL_UNCONFIGURED` 503: neither sender setup is present.
- `E_EMAIL_DELIVERY` 502: the sender refused or did not answer.

`POST /api/auth/verify-otp` takes `{ email, code }`. It allows five wrong tries, then burns the code. The five-wrong-try burn and the send cooldown are serialized per email inside one Worker isolate. Across isolates, or inside KV's eventual-consistency window, two requests can still share one try; the per-IP edge budget, the 10-minute code TTL and the single-use burn bound that residual race.

Common verify errors:

- `E_BAD_BODY` 400: body is not JSON with an `email` string and `code` string.
- `E_BODY_TOO_LARGE` 413: the request body is over 1 MiB.
- `E_EMAIL_INVALID` 400: address shape failed.
- `E_OTP_MISMATCH` 401: wrong code. Further wrong tries reduce the attempt budget.
- `E_OTP_BURNED` 401: too many wrong tries. Request a new code.
- `E_OTP_EXPIRED` 401: no active code exists, or it is older than 10 minutes. Request a new code.
- `E_ACCOUNT_DISABLED` 403: an admin disabled the account. If `EMAIL_SUPPORT` is set, the message includes that address.

A successful verify sets the `bdash_session` cookie with `HttpOnly`, `Secure`, `SameSite=Strict`, and `Max-Age=604800` (7 days). The cookie is required. A plain HTTP page will not receive it in a normal browser.

Auth routes also pass through the edge rate budget (`VANT_EDGE_RATE_PER_MIN`). `GET` and `DELETE /api/auth/session` spend the `auth-session` scope before any store read. A logout records `auth.session.destroyed` only for a live session. Seat bind and release (`POST` and `DELETE /api/session`) spend a separate `session` scope before any store read or pod check. A refused budget answers 429 with `E_EDGE_THROTTLED`, `Retry-After`, and `retryAfterSeconds`. Wait and retry, or raise the limit deliberately. JSON answers from these routes carry `Cache-Control: no-store`.

## Accounts and roles

The first verified account on a deployment becomes admin. Every later verified account is a viewer. Concurrent first verifies can race because KV has no atomic compare-and-set. Set `BOLETE_ADMIN_ACCOUNT` to make the admin deterministic:

- The matching address becomes admin on verify, even if it is the first account.
- An existing viewer with that address is promoted to admin on its next verify.
- The pinned admin cannot be disabled through the UI route. A disable attempt returns 409 `E_ADMIN_PROTECTED`. To retire it, point `BOLETE_ADMIN_ACCOUNT` at another address first.

Admin account routes:

- `GET /api/users` returns the account roster. It is admin only. Other roles get 403 `E_FORBIDDEN`. The roster shows an email hash, role, status, and created time. It never shows the email.
- `POST /api/users/set-status` takes `{ emailHash, status }`, where status is `active` or `disabled`.
- Self-disable returns 400 `E_SELF_DISABLE`. Ask another admin.
- An unknown account returns 404 `E_NO_ACCOUNT`.
- A disabled account fails at every gate: sign-in verify, session probe, bridge calls, and admin routes. A disabled account sees 401 `E_ACCOUNT_DISABLED` on the session probe and 403 on seat bind and verify.
- Disabling an account clears every operator seat that belongs to it. The ledger records `auth.account.disabled` and, when seats were cleared, `auth.seat.operator.released` with reason `account_disabled`.

To disable an account:

1. Sign in as an admin.
2. Open the Users page (`/users`).
3. Find the row by its email hash.
4. Choose **Disable account** and confirm.

To re-enable it, choose **Enable account** on the same row. A disable records a session cutoff, so every session minted at or before the last disable stays dead after the account is active again. The person must sign in again.

## Guest seats

A guest seat is a `vguest_` token. It is separate from a dashboard account role.

- With a live account session, binding stores the token on the server and returns `{ ok: true, bound: true }`.
- Without an account session, binding sets an HttpOnly `vg_session_<property>` cookie for 24 hours and returns `{ ok: true, bound: false }`. The tab keeps the token in sessionStorage only.
- The server verifies a new guest token against the pod with a safe read call before binding it.
- A later guest bind replaces an operator seat on that property and records `auth.seat.operator.released` with reason `guest_bind`.

Common guest bind errors:

- 400: "That is not a guest token." The value does not start with `vguest_` or is over 512 characters.
- 400 `E_GUEST_REFUSED`: the pod rejected the token. Mint a new one with `vant guest issue --name <name>`.
- 503 `E_GUEST_VERIFY_FAILED`: the pod did not answer, or `VANT_PROPERTY_<ID>_ORIGIN` is not configured. The detail names the missing origin key.
- 403 `E_ACCOUNT_DISABLED`: the account session belongs to a disabled account.
- 401 `E_NO_SESSION`: no live account session, or the session ended before the seat could be saved. Sign in again.

Useful pod commands:

```bash
vant guest issue --name dashboard
vant guest list
vant guest revoke <id-or-name>
```

`vant guest list` never shows raw tokens. A revoked guest is dead on the next call in every process.

To clear a guest seat:

- In Settings, choose **Release seat** to clear the server-bound seat and the tab token for the active property.
- For a tab-only token, choose **Clear saved tab token** or **Forget tab token**.
- An admin can also clear a guest's access by revoking the guest on the pod.

## Operator seats

An operator seat is a short-lived, tool-scoped `vopcap_` token for the dashboard admin seat. Mint one on the pod host:

```bash
vant guest seat --name dashboard
vant guest seat --name dashboard --expires 2h
```

The default lifetime is one hour. The maximum is 24 hours. The pod stores only a SHA-256 hash in the brain-scoped `operator-seats.json` ledger. The ledger allows at most 100 active seats. A seat token is not a guest identity and has no guest role.

The pod accepts a seat token on `/mcp/exec` and `/mcp/events` even when `VANT_MCP_REQUIRE_KEY=true`. It enforces the fixed allowlist in `lib/operator-seat.js`. The allowlist covers the dashboard lanes, including guest and pairing administration, safe `vant_config_get` keys, brain notes and search, memory, chat, forum, carriers and travelers, market, escrow, teams, consensus, nodes, and some status and workspace tools. Host config writes, the sudo and habitat authority verbs (grant/revoke/escalate/createTask, workspace/role/policy writes, and habitat token mint/revoke), and arbitrary tools return 403 `E_OPERATOR_TOOL_DENIED`. Sudo and habitat status reads stay allowed, but a seat cannot widen sudo scopes or mint a `vant_` habitat token. A `vant_call` pivot is checked before the allowlist, so it cannot reach a tool outside the allowlist.

Binding rules:

1. Sign in as an admin account.
2. Open Settings for the active property.
3. Paste the `vopcap_` token into the operator seat field and bind it.
4. The Worker verifies the token against the pod with a safe `guest_list` read, then stores it on the server session.
5. The browser never receives or keeps the operator token. The server holds it.

Bind errors:

- 400 `E_OPERATOR_TOKEN_INVALID`: token is empty, over 512 characters, or does not match the `vopcap_` shape. A `vguest_` token or the pod master key does not work here.
- 401 `E_NO_SESSION`: no live account session, or the session ended during the pod's token check. Sign in again.
- 403 `E_ACCOUNT_DISABLED`: the account is disabled.
- 403 `E_FORBIDDEN`: the account role is viewer. Only admins can bind an operator seat.
- 503 `E_OPERATOR_VERIFY_FAILED`: the pod did not answer the check, or the property origin is missing. Check the pod and `VANT_PROPERTY_<ID>_ORIGIN`.
- 400 `E_OPERATOR_REFUSED`: the pod refused the token. Mint a new one with `vant guest seat`.

Seat lifetime and release:

- The absolute lifetime is `VANT_OPERATOR_SEAT_TTL_SECONDS` (default 3600 seconds). The TTL is set at bind time and is capped by the pod token's own lifetime.
- The idle timeout is `VANT_OPERATOR_SEAT_IDLE_SECONDS` (default 1800 seconds). A seat that is not used within the idle window stops working.
- A disabled account clears its operator seats.
- An account that is no longer admin cannot use an operator seat.
- **Release seat** in Settings calls `DELETE /api/session?p=<property>`, which clears the server-bound seat and the property cookie. The ledger records `auth.seat.operator.released` with reason `user_release`.
- A later guest bind replaces the operator seat and records reason `guest_bind`.
- A live operator seat takes precedence over a stale guest Bearer in the tab.

A guest seat can read what the pod allows to that guest. Admin pages and write-class actions need an admin account with an active operator seat. For example, saving dashboard display settings returns 403 `E_OPERATOR_SEAT_REQUIRED` unless the session has an active operator seat for that property.

## CSRF guard and exec body cap

State-changing API routes require same-origin fetch metadata and JSON. This covers `/api/mcp/exec`, `/api/session`, `/api/auth/request-otp`, `/api/auth/verify-otp`, `/api/auth/session`, `/api/users/set-status`, `/api/users`, `/api/lander`, `/api/dashboard-settings`, and `/api/r/relay`:

- 403 `E_CROSS_ORIGIN`: `Origin` or `Referer` does not match the dashboard, or `Sec-Fetch-Site` is `cross-site` or `same-site`.
- 415 `E_JSON_REQUIRED`: a POST, PUT, or PATCH carried a non-JSON `Content-Type`.
- The guard runs before any rate budget, body read, or store access. It applies only to methods that change state. Requests with no browser fetch metadata and a JSON (or absent) `Content-Type` still pass, so server-to-server clients and signed relay senders keep working.
- `/api/mcp/exec` is capped at 1 MiB of UTF-8 bytes and answers 413 `E_BODY_TOO_LARGE` over the cap.
- Guest and operator seat checks against the pod do not follow redirects. A pod 3xx answers 503 `E_GUEST_VERIFY_FAILED` or `E_OPERATOR_VERIFY_FAILED`. The check answer shares the 1 MiB cap; an oversized or unreadable answer also answers 503.

## Sign out and return to sign-in

- **Sign out (end session)** deletes the server-side session and clears the `bdash_session` cookie. The response can still answer `{ ok: true }` when the session is already gone. Any pod tokens saved on the server are removed with the session. It also calls `DELETE /api/session?p=<property>` so a fallback property cookie clears.
- **Sign out (forget token)** in tab-only mode forgets the token for this tab and clears the tab's stored copy. It also calls `DELETE /api/session?p=<property>` so an HttpOnly `vg_session_<property>` fallback cookie is expired on the server. Even if that call fails, local state still clears.
- The confirmation dialog is required. It explains which kind of sign-out is about to run.
- Signing out clears the tab's channel keys too. You must redeem a pairing voucher again to bind a new e2e channel key.

## Confirm the fix

1. Check the session probe in a signed-in tab:

   ```bash
   curl -s -i https://<your-dashboard>/api/auth/session?p=local
   ```

   Expect 200 `{ "role": "admin", "bound": true, "operator": false }` or a similar honest answer. Expect 401 `E_NO_SESSION` when signed out. Expect 503 `E_STORE_UNCONFIGURED` when the KV binding is missing.

2. Open `/audit` as an admin and read **This app's events**. Confirm the expected kinds appear, for example `auth.otp.requested`, `auth.otp.verified`, `auth.session.created`, `auth.seat.operator.bound`, or `auth.seat.operator.refused`.

3. In Settings, confirm the active seat line names the seat you expect: operator, guest, or tab-only guest token.

4. Try one read action on `/status` and one allowed admin action. A refusal code is the security chain working. Read the code and the plain detail before retrying.

## Related

- [Dashboard Runbook: Connection](/vant/dashboard/runbook-connect)
- [Dashboard Runbook: Relay and Pairing](/vant/dashboard/runbook-relay)
- [Dashboard Runbook: Incidents and Evidence](/vant/dashboard/runbook-incident)
- [Multi-Guest Auth](/vant/security/multi-guest-auth)
- [Dashboard Enterprise Guide](/vant/dashboard/enterprise)
- [Dashboard Reference](/vant/reference/dashboard)
