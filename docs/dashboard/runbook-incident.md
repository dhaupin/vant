---
version: 0.8.6
permalink: /dashboard/runbook-incident
layout: default
title: "Runbook: Dashboard Incidents and Evidence"
nav_order: 308
description: Handle dashboard-related security incidents on Bolete: preserve evidence, disable accounts, revoke seats, rotate relay keys, and read app and pod audit records.
---

# Runbook: Dashboard incidents and evidence

This runbook covers the dashboard's own surfaces during an incident. The general [Incident Response](/vant/operations/incident-response) page owns the severity ladder, decision roles, and the closing record. Read that page first. This page names the dashboard evidence sources, the dashboard actions that stop access, and the order to use them.

The dashboard has three separate evidence surfaces:

- **This app's events** in the `/audit` inbox. These are the dashboard Worker's own ledger rows: sign-in attempts, sessions, seat bind and refusal, account status changes, lander changes, and bridge refusals. Rows live for two weeks. They hold no emails, tokens, or session ids.
- **The pod audit ledger** on `/audit`, read through `vant_audit_list`. This is the pod's own authority record for tool calls and system events. Retention and integrity are owned by the pod. The dashboard only displays what the pod returns.
- **The browser action trail** on `/audit` for an operator seat. This is local to one browser. It holds up to 50 tool calls with tool name, time, success flag, and outcome code. It never holds arguments or results.

Connection breakers on `/audit` and `/status` show whether this dashboard edge paused calls to a property after repeated failures. They describe reachability, not a person's actions.

## Order of operations

1. Decide whether this is an incident using the general ladder. A single typed refusal is the security chain working, not an incident. A credential outside its env var, a disabled-account bypass, a suspicious relay send, or a wrong-account action can be an incident.
2. Copy evidence before you change access. Export or snapshot the records you may need.
3. Stop access with the narrowest control that fits: disable the account, release the seat, revoke the guest, rotate the key, or turn the relay off.
4. Verify the stop held.
5. Write the dated record under the general incident process.

Do not clear the browser action trail, delete audit rows, rotate a key, or disable an account before you have copied the related evidence.

## Preserve evidence

### Export the pod audit ledger

The pod ledger is usually the primary record. On `/audit`, an operator seat can read it through `vant_audit_list`.

1. Sign in as an admin and bind an active operator seat in Settings.
2. Open `/audit` and go to **Pod event history**.
3. Set the limit to the largest useful value (50, 100, or 200).
4. Search or filter by action if you need a narrower set.
5. Choose **CSV** or **JSON** under **Export shown rows**. The file is built in this browser and adds no data to the pod. It contains only the rows shown after search and filters.
6. Keep the original file untouched and record when and from which property it was exported.

Saved filters on this page store only the search text, event filter, and limit in this browser for this property and seat. They store no audit data.

If the pod itself reports an audit chain problem, stop treating the ledger as complete evidence. Follow the general [Incident Response](/vant/operations/incident-response) page and the pod audit tools instead. Do not call `audit.acknowledgeTamper()` to clear an alarm before the ledger is safe.

### Copy this app's events

The app inbox is admin only and lives in KV. Every row carries a kind, a time, and a detail object with non-personal fields.

1. Sign in as an admin.
2. Open `/audit` and read **This app's events**.
3. Set the limit to 50, 100, or 200.
4. Filter by kind or search text. The kinds include:
   - `auth.otp.requested`, `auth.otp.cooldown`, `auth.otp.verified`, `auth.otp.failed`, `auth.otp.burned`
   - `auth.session.created`, `auth.session.destroyed`
   - `auth.seat.guest.bound`, `auth.seat.guest.refused`
   - `auth.seat.operator.bound`, `auth.seat.operator.refused`, `auth.seat.operator.released`
   - `auth.account.disabled`, `auth.account.activated`
   - `bridge.refused`
5. Copy the displayed rows or take a screenshot that shows the time, kind, and detail. The page does not mount an export button for this inbox.
6. Retention is 14 days. Copy rows now if the incident is older than that, and state plainly if the rows have expired.

The inbox holds no target email or email hash by design. Use the `/users` roster for account identity by email hash and the pod guest ledger for guest identity.

### Save the browser action trail

On the affected browser, with an operator seat active, open `/audit`. The **Dashboard action trail** panel lists the last 50 tool calls made from that browser. If you need the tail before clearing, copy it now. Choosing **Clear trail** deletes only this browser's copy and does not change the pod ledger.

### Record environment state

Before you rotate or redeploy, record:

- The dashboard URL and active property id.
- The deployed build stamp. `GET /api/build` returns `{ stamp }`, and a stale page shows the out-of-date screen instead of running a mixed deploy.
- The relevant Pages settings names and whether they are set, never their secret values.
- The edge breaker state for each property from `/audit` or `/status`.

## Stop access

Choose the narrowest control for the case.

### Disable a dashboard account

Use this for a compromised or misused dashboard login.

1. Sign in as an admin.
2. Open `/users`.
3. Find the account row by its email hash.
4. Choose **Disable account** and confirm.

A disabled account fails at every gate: sign-in verify, session probe, bridge calls, and admin routes. Disabling also clears every operator seat owned by that account. The app ledger records `auth.account.disabled`, and `auth.seat.operator.released` when seats were cleared. The browser receives `E_ACCOUNT_DISABLED`.

Limits to state plainly:

- Self-disable is refused with `E_SELF_DISABLE`. Use another admin account.
- The account pinned by `BOLETE_ADMIN_ACCOUNT` cannot be disabled. The route returns 409 `E_ADMIN_PROTECTED`. To retire it, change the pin to another address first, redeploy, then disable the old account.
- Existing account sessions are rejected by the account status check. A live browser still holds the cookie until it expires or the server session is deleted, but every use returns a disabled refusal.

### Sign out and release seats

On the affected browser or for the active property:

- **Release seat** in Settings calls `DELETE /api/session?p=<property>`. It clears the server-bound seat and the property cookie. The app ledger records `auth.seat.operator.released` with reason `user_release` when an operator seat was bound.
- **Clear saved tab token** removes the tab-only guest token from this browser. It does not touch a server-bound seat.
- **Sign out (end session)** deletes the server-side account session, clears the `bdash_session` cookie, and drops pod tokens saved with the session. The app ledger records `auth.session.destroyed`. The tab's channel keys are cleared too.
- **Forget tab token** clears the tab-only token for the active property.

Releasing a seat does not revoke the underlying token at the pod. If the token itself may be exposed, also revoke the guest or let the operator seat expire, or rotate the relevant pod config.

### Revoke a pod guest

A dashboard guest seat uses a pod guest token. The pod owns the guest ledger. On the pod host:

```bash
vant guest list
vant guest revoke <id-or-name>
```

`vant guest list` shows the roster and never shows raw tokens. Revoking a guest makes the token dead at once in every future process. The dashboard will then show a refusal such as `E_GUEST_REFUSED` on the next bind, or the pod will refuse the next call.

### Expire or deny an operator seat

An operator seat token is stored hashed in the brain-scoped `operator-seats.json` ledger on the pod and server-side in the dashboard session.

- Release it in Settings with **Release seat**.
- Disable the owning dashboard account. This clears its operator seats.
- Let the absolute TTL run out (default 1 hour), or let it idle out (default 30 minutes).
- The pod enforces a fixed allowlist. Host config writes, sudo, and arbitrary tools return 403 `E_OPERATOR_TOOL_DENIED` even with a live seat.

If a `vopcap_` token leaks, treat it as live until its TTL or until the pod revokes it. Check the operator seat ledger and the app audit kinds `auth.seat.operator.bound` and `auth.seat.operator.refused`.

### Rotate relay and channel keys

Use this when a relay gate key or end-to-end channel key may be exposed.

Gate key:

1. Copy evidence first.
2. Run `vant relay gate` on the pod host. The new key is shown once and persisted in the pod config.
3. Update `VANT_RELAY_GATE_KEY` in Pages settings for Production and Preview.
4. Redeploy.
5. Update every external signer. Old signatures get 401.

Channel key:

1. Copy evidence first.
2. Run `vant relay channel` on the pod host. The old key stops opening rides.
3. Create a pairing voucher and redeem it again to bind the new key into the browser profile and tab. The new key is delivered once beside the guest token.
4. Check `/chain` after a request. A sealed ride should answer from the sealed lane. A failover record names the refusal reason.

To turn the dashboard relay off completely, unset `VANT_RELAY_ENABLED` or set it to `0`, then redeploy. On the pod side, run `vant config set relay.enabled false` and restart the boot. For more detail, read [Dashboard Runbook: Relay and Pairing](/vant/dashboard/runbook-relay).

### Stop the whole dashboard side

If the Pages project itself is suspect, stop traffic at the Cloudflare project or remove the custom domain. This is a deploy action, not a runbook toggle. The pod door remains the authority for pod data, so shutting the dashboard does not open the pod. Check the pod's own access controls separately.

## Verify the stop held

1. From a fresh browser profile, try the disabled account's sign-in code. Expect 403 `E_ACCOUNT_DISABLED` at verify, or no code if the sender path is also removed.
2. In a signed-in tab, call `GET /api/auth/session?p=<property>` with the old cookie. Expect 401 `E_NO_SESSION` or `E_ACCOUNT_DISABLED`.
3. Try one admin action with the old seat. Expect a typed refusal, not a silent success.
4. Re-read `/audit`. Confirm the app ledger recorded the account, seat, or session event you expected.
5. Re-read `/chain` or `/api/r/capabilities` after a relay change. Confirm the lane or capability state you intended.

## Known diagnostic details

- A stale deploy screen means the page build stamp and `GET /api/build` stamp disagree. Reload to get a matched pair. Do not treat a stale deploy as proof of compromise by itself.
- A breaker opens after five consecutive failures and holds for 15 seconds, then allows a half-open probe. Four hundred class answers count as a reachable pod. A breaker state is a reachability fact, not an actor signature.
- The dashboard account layer and pod guest layer are separate. Disabling a dashboard account does not revoke pod guest tokens. Revoking a pod guest does not remove a dashboard account. Do both when the case crosses both layers.
- The app audit ledger writes are best-effort. A ledger write failure never fails the request it observes. If a row is missing, state that plainly instead of assuming the action never happened. Use the pod ledger as the independent record for pod actions.
- The two-week app ledger TTL is the retention limit in KV. A copied export or screenshot is the only record after that.

## Related

- [Incident Response](/vant/operations/incident-response)
- [Dashboard Runbook: Sign-in and Seats](/vant/dashboard/runbook-auth)
- [Dashboard Runbook: Relay and Pairing](/vant/dashboard/runbook-relay)
- [Dashboard Runbook: Connection](/vant/dashboard/runbook-connect)
- [Multi-Guest Auth](/vant/security/multi-guest-auth)
- [Streams and Upgrades](/vant/security/streams)
- [Web Frontend Headers](/vant/operations/web-headers)
- [Runbook: Corrupted Brain](/vant/operations/runbook-brain-corruption)
- [Runbook: Lost Key](/vant/operations/runbook-key-loss)
- [Runbook: Mesh Split](/vant/operations/runbook-mesh-split)
- [Privacy](/vant/security/privacy)
