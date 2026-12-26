---
version: 0.8.6
permalink: /dashboard/runbook-relay
layout: default
title: "Runbook: Dashboard Relay and Pairing"
nav_order: 307
description: Diagnose dashboard relay, pairing voucher, e2e channel key, and sealed route problems on Bolete.
---

# Runbook: Dashboard relay and pairing

This runbook covers the dashboard relay flavor, pairing vouchers, the end-to-end channel key, and the route record on `/chain`. The pod remains the authority for data, permissions, and policy. For the relay wire contract, read [The Relay](/vant/operations/relay). For the do-it recipes, read [The Relay Playbook](/vant/operations/relay-playbook).

The dashboard is one of three r/2 relay flavors:

- `dashboard-relay`: the dashboard's own Cloudflare Pages Functions, mounted only when `VANT_RELAY_ENABLED` is `1` or `true`. It mounts `GET /api/r/capabilities` and `POST /api/r/relay`.
- `solo-relay`: the separate `web/relay` Pages project. It has no KV, no accounts, and hop-only posture.
- `headless-pod-relay`: the pod's own webhook transport on port 3467 by default.

The dashboard never opens channel keys by itself. It holds no channel key in its code or settings. A paired browser holds the e2e channel key for its own profile and tab.

## Quick triage

| Symptom | Likely cause | First action |
|---------|--------------|--------------|
| `GET /api/r/capabilities` returns 404 | `VANT_RELAY_ENABLED` is not `1` or `true` | Set it in Pages settings for Production and Preview, then redeploy |
| Capabilities shows `"gateReady": false` | `VANT_RELAY_GATE_KEY` is missing or shorter than 16 characters | Mint a key with `vant relay gate` or another 256-bit hex value, then set it as a secret and redeploy |
| `POST /api/r/relay` returns 503 "relay is on but has no gate key" | Relay lane request without a valid gate setup | Set `VANT_RELAY_GATE_KEY` and redeploy |
| `POST /api/r/relay` returns 401 "A relay envelope needs the X-Signature-256 header or a sealed payload" | External relay lane request is unsigned | Sign the raw body bytes with the gate key, or send a complete seal |
| 401 "The signature is invalid" | Wrong gate key, or the body was changed after signing | Re-sign the exact raw bytes with the current gate key |
| 401 "The envelope timestamp is outside the allowed time window" | `ts` or seal `ts` is older or newer than 10 minutes | Fix clock skew and send a fresh envelope |
| 401 "The seal signature is invalid" | Seal covers the wrong bytes or wrong key | Compute `HMAC-SHA256(gateKey, ct)` over the `ct` string exactly |
| 413 "The request body is too large" | Body is over 1 MiB of UTF-8 bytes, or its declared `Content-Length` is over the cap | Send a smaller envelope |
| 404 from the relay page or endpoint | Relay is off, or this deploy is not a relay | Enable the relay or point Settings at the correct relay origin |
| Settings relay check says "This address answered, but it is not a relay." | The origin has no r/2 capabilities route | Check the origin points to a relay deployment, not a dashboard or pod root |
| Settings relay check says "not compatible" | Relay is not r/2, or it allows unencrypted traffic | Use an r/2 relay whose caps say `e2e: envelope-required` |
| Pairing page says operator seat is needed | Account is a viewer or has no active operator seat | Bind a `vopcap_` seat in Settings |
| Pairing redeem says code mismatch, expired, or no pending code | Voucher is wrong, already used, or older than 24 hours | Create a new voucher |
| Chain page shows failover to the direct pod bridge | Sealed lane refused or no channel key is bound | Read the recorded reason, check pairing, and check the relay route |
| Requests still go direct after pairing | "Reach this pod through the relay route" is off, a direct pod address is saved, or the key is not bound in this tab | Clear the direct pod address if you want the relay lane, bind a new key by pairing again, then turn the relay route on |

## Enable and verify the relay mount

Set these in the dashboard Pages project settings for both Production and Preview:

```text
VANT_RELAY_ENABLED=1
VANT_RELAY_GATE_KEY=<at least 16 characters, ideally 256-bit hex>
```

Mint a gate key on the pod host so you do not invent a weak one:

```bash
vant relay gate
```

The command prints the key once and persists it in the current brain config. Treat it as a secret. Copy it into Pages settings, then redeploy. Do not put it in tracked code or in `VITE_*` values, because Vite inlines those into the public browser bundle.

Verify the public posture:

```bash
curl -s https://<your-dashboard>/api/r/capabilities
```

A mounted relay answers 200 with a caps shape. Check these fields:

- `relay` is `r/2`.
- `flavor` is `dashboard-relay`.
- `e2e` is `envelope-required`.
- `gated` is true when a gate key is set.
- `gateReady` is true only when `VANT_RELAY_GATE_KEY` is present and at least 16 characters.
- `surface` lists `POST /api/r/relay`.
- A mounted 200 carries `access-control-allow-origin: *`, so another dashboard's Settings and Chain cards can verify this relay from the browser. The solo relay sends the same header. The 404 stays without CORS widening.

An unmounted relay answers 404 `{ "error": "Not Found" }`. That is the same posture answer as an unmounted pod route.

In Settings, the **Let this site act as a relay** card reads the same caps page. Choose **Check again** after an env change. The card never guesses from cached data.

## Relay lane vs browser lane

`POST /api/r/relay` has two lanes. The lane is chosen from the request headers and identity, not from a field in the body.

### Browser lane

The browser lane applies when the request has no `X-Signature-256` header and carries one of these seats:

- A Bearer `vguest_` token.
- A Bearer `vopcap_` operator seat token.
- A server-bound pod token resolved from the account session cookie for `?p=<property>`.

The browser lane passes the request through the pod bridge with the server-side token. It needs no gate secret, and no credential rides inside the envelope. It serves the bridge families: `relay.sync`, `relay.lost`, `relay.call`, `relay.travel`, and `relay.ride` from a paired browser. It refuses `relay.hop` with an ack carrying `E_RELAY_UNKNOWN_EVENT`, because a hop makes the edge fetch another public origin and needs the signed relay lane. A ride body must be `{ ct }`, a sealed AES-256-GCM envelope made with the end-to-end channel key. The relay only carries the sealed ride. The pod opens it. A `relay.sync` body is one `{ name, content }` or a non-empty `{ entries: [{ name, content, format? }] }` batch; every entry needs string `name` and `content`, a batch is limited to 64 entries, and a larger or malformed batch answers `E_RELAY_NEEDS_ENVELOPE` before any door call. Bridge answers from the pod are read under a 1 MiB cap and cancelled on overflow. An answer body that breaks or crosses the cap answers a typed `E_RELAY_UPST` ack, not a thrown 500. A pod HTTP 200 whose `result` carries `isError: true`, `ok: false`, or `truncated: true` counts as a refusal: the batch stops and the ack answers `E_RELAY_UPST` with the safe pod reason code when the pod sent one; later entries never turn a refusal into success.

Typical browser lane failures are seat failures, not relay gate failures. Read [Dashboard Runbook: Sign-in and Seats](/vant/dashboard/runbook-auth) for `E_NO_SESSION`, `E_ACCOUNT_DISABLED`, and guest or operator seat refusals.

### Relay lane

The relay lane applies to external webhook senders: requests with the `X-Signature-256` header or requests from a non-browser sender. A relay lane request needs a valid gate setup. There are two credentials:

1. **Header law**: `X-Signature-256: <HMAC-SHA256 hex of the raw body bytes, keyed by the gate key>`. The door parses the JSON envelope first, then checks the header against the exact raw bytes.
2. **Sealed payload**: `payload = { ct, seal: { sig, ts } }`, where `sig` is `HMAC-SHA256` hex over the `ct` string keyed by the gate key, and `ts` is within 10 minutes. A complete valid seal skips the header law. A present but invalid or malformed seal refuses 401 like a missigned header, and only a complete validated seal is forwarded.

The relay lane accepts `relay.hop`, `relay.sync`, `relay.lost`, `relay.call`, and `relay.travel`. It is the only lane that accepts `relay.hop`; the browser lane refuses it. A hop carries `x-relay-forward` HMAC-SHA256 over the method, target origin, path, and forward body, keyed by the gate key. A hop origin must be a public dotted host name or a public IP literal. `localhost`, `*.localhost`, and single-label host names are refused with `E_RELAY_BAD_ORIGIN` before any fetch. It refuses `relay.ride` with an ack reply carrying `E_RELAY_UNKNOWN_EVENT`, because only a paired browser may ride. Sign for the pod's own webhook transport instead when you need a ride from a non-browser sender.

The edge is stateless. It checks the seal timestamp window but keeps no cross-request replay cache. The pod's own transport adds the byte-identical replay gate on its own route. A 409 replay refusal belongs to that transport, not to the edge function.

`GET /api/r/relay` (or any other non-POST method) answers 405 `E_METHOD_NOT_ALLOWED` with `allow: POST`, nosniff, no-referrer, and no-store headers. A 404 answer on `POST /api/r/relay` means the relay posture is off; that 404 is JSON with nosniff and no-referrer headers. An enabled relay POST also uses the dashboard same-origin/JSON guard before its rate budget: a cross-origin `Origin`/`Referer` or a `cross-site`/`same-site` `Sec-Fetch-Site` answers 403 `E_CROSS_ORIGIN`, and a non-JSON POST body type answers 415 `E_JSON_REQUIRED`. Signed server-to-server senders carry no browser fetch metadata and a JSON (or absent) `Content-Type`, so they pass. Every accepted relay POST spends the per-client-IP `relay` edge budget (`VANT_EDGE_RATE_PER_MIN`) before any body read or hop fetch; a spent budget answers 429 `E_EDGE_THROTTLED` with `Retry-After`. A pod bridge 3xx answer is refused with 502 `E_BRIDGE_UNREACHABLE`; the bridge does not follow redirects, and seat-verification calls to the pod refuse redirects the same way.

## Ack replies and transport statuses

Transport refusals use HTTP statuses:

- 400: body is not a JSON crew envelope with `event`, `from`, `ts`, `nonce`, `payload`, and `v`.
- 401: unsigned, missigned, stale, or invalid seal.
- 404: relay posture is off.
- 405: wrong method.
- 413: body over 1 MiB of UTF-8 bytes, or a declared `Content-Length` over the cap.
- 429: the `relay` edge rate budget for this client address is spent (`E_EDGE_THROTTLED`, with `Retry-After` and `retryAfterSeconds`).
- 503: relay is on but has no usable gate key.

Application refusals ride inside a 200 ack as `{ received, event, handlers, dispatched, reply: { ok: false, code, error } }`.

| Reply code | Meaning | Fix |
|------------|---------|-----|
| `E_RELAY_UNKNOWN_EVENT` | Event is not accepted on this lane, including a relay-lane ride or a browser-lane `relay.hop` | Use an allowed event, or sign for the pod webhook for a ride or a hop from outside the browser |
| `E_RELAY_BAD_ORIGIN` | Hop origin is not a full public HTTPS origin, or it is a private, loopback, link-local, or metadata address | Use a public HTTPS origin with a valid host name |
| `E_RELAY_BAD_PATH` | Hop path does not start with `/` or is not a clean URL path | Send a rooted clean path |
| `E_RELAY_NEEDS_ENVELOPE` | Required payload shape is missing, `ct` is not an AES-256-GCM envelope, or a `relay.sync` batch has over 64 entries | Send the documented payload shape with an envelope made with the e2e channel key, or split the batch |
| `E_RELAY_POD_AUTH` | The pod door answered 401: it requires a valid pod credential, and the call carried none or carried an invalid one | Send a valid guest or seat token in the `Authorization` header (relay lane), or bind a seat again in Settings (browser lane) |
| `E_RELAY_UPST` | Any other refusal or failure: an edge refusal (`E_EDGE_THROTTLED`, `E_BRIDGE_BREAKER`, `E_BRIDGE_UNREACHABLE`, or a missing property origin), a hop target that answered with a redirect (the relay does not follow redirects), an unreachable target or body over the size cap, a pod bridge answer whose body breaks or is over 1 MiB, an in-band pod refusal (`result.isError`, `result.ok: false`, or a truncated marker), or another pod refusal. The message names the pod's own reason code (for example `E_OPERATOR_TOOL_DENIED` or `E_GUEST_ADMIN`) when the pod sent one; the pod's free text is never echoed | Read the message: fix the edge budget, breaker, or origin, use a hop target that does not redirect, or check the tool and the seat for the call |
| `E_RIDE_OFFLINE` | Pod ride dispatch ran before relay posture and channel key were ready | Arm the pod relay posture and channel key, then restart |
| `E_RIDE_DECODE` | Wrong or stale channel key, or bent inner payload | Re-pair or re-envelope with the current key |
| `E_RIDE_REPLAY` | Inner nonce was already spent in the TTL window | Use a fresh nonce per ride |
| `E_RIDE_DISPATCH` | Pod door could not be reached for the ride | Check the pod door |
| `E_RIDE_CLOCK_UNTRUSTED` | Clock guard refused the replay check after a wall jump | Fix the clock, then try again |

A sealed ride can also return typed door refusals in the ack, or fail over to the direct pod bridge. The route record on `/chain` names the lane that answered or the failover reason.

## Pairing vouchers and the e2e channel key

Pairing does two things in one step: it creates a guest identity and can deliver the raw e2e channel key once.

### Create a voucher

1. Sign in as an admin and bind an operator seat in Settings. Creation is write class.
2. Open the Pairing page (`/pairing`).
3. Choose **Create pairing voucher**.
4. Copy the `vhpair-` code or show the QR code. The code is shown once. The pod stores only a hash of it.
5. The voucher works once and expires after 24 hours.

The QR code opens `/pairing?code=<voucher>` on the other device and keeps the active `?p=` property. The pod command `vant guest pair --code <code>` can redeem a voucher headlessly instead.

### Redeem a voucher

On the pairing device:

1. Open `/pairing`, or scan the QR code so the code is prefilled.
2. Choose **Redeem voucher**.
3. On success, copy the new `vguest_` guest token from the result. It is shown once. The result also shows the guest ID and role.
4. If the pod's ride face is armed (`relay.enabled` and `relay.channelKey` set on the pod), the same reply carries the raw `channelKey` once, with `e2e: "bound"`. The browser binds it to this profile and tab on reception.
5. The channel key is kept in memory and in this tab's session storage only. It is never written to localStorage or any server surface. Signing out clears it.

If `e2e` is `"unbound"` or no `channelKey` arrives, the pod did not deliver a key. Requests then ride the direct pod bridge. Re-arm the pod relay posture and channel key, then create and redeem a new voucher.

Common pairing refusals:

- The page says pairing vouchers need an operator seat: bind a `vopcap_` token in Settings.
- `pairing code mismatch`: wrong code. Check the code and try again.
- `pairing code expired`: the voucher is older than 24 hours. Create a new one.
- `no pending pairing code`: the voucher was already used, or the pod ledger has no pending voucher. Create a new one.
- Any other refusal: read the typed code and detail on the page. The pod door stays the authority.

`vant guest seat` mints the operator seat. `vant guest issue` mints a plain guest token. They are different tokens and are not interchangeable.

## Use a relay from the dashboard

In Settings:

1. Under **Relay route (your relays, in order)**, enter the HTTPS origin in the **Relay address** field and choose **Check and add**. The page reads `/api/r/capabilities` and adds the hop to your local route plan only when the relay speaks `r/2` and requires encryption (`envelope-required`). Under **Connect through a relay**, **Check and save** stores one origin in this browser as a local record. Saved relay addresses and hops stay in this browser as planning records.
2. Under **Relay use (how you reach the pod)**, turn on **Reach this pod through the relay route** when a bound e2e key is ready and no direct pod address is saved. Sealed requests from this browser then go to this site's relay at `/api/r/relay` and on to the pod.
3. If a direct pod address is saved, calls go straight to that door. If no channel key is bound or relay use is off, calls go to the direct pod bridge. The Chain page names the lane that answered.

The Chain page (`/chain`) shows the per-property hop list in order and the route record from the last door call. Typical route records include direct, own edge bridge, sealed ride e2e, sealed cruise through the pod webhook, and failover to the direct pod bridge with the refusal reason. A sealed-ride refusal never hides itself: the dashboard records the failover and still tries the direct pod bridge so the page keeps working.

The pod webhook cruise lane uses the pod's webhook transport base, entered in Settings. The seal signature made with the channel key is the credential on that lane. Plain `http://` is accepted only for loopback or private LAN addresses. Use `https://` for any other address.

## Relay provider mode

Provider mode is additive and optional. Its values are read at request time from Pages settings:

| Name | Default | Effect |
|------|---------|--------|
| `VANT_RELAY_PROVIDER_MODE` | off | Set to `1` or `true` to add a `provider` block to `/api/r/capabilities` |
| `VANT_RELAY_PROVIDER_SLOTS` | `32` | Advertised install-wide live slot ceiling |
| `VANT_RELAY_PROVIDER_SLOTS_PER_USER` | `1` | Advertised per-account slot ceiling |
| `VANT_RELAY_PROVIDER_GRACE_HOURS` | `48` | Advertised reap grace in hours |

When provider mode is off, the `provider` key is absent entirely. `storeReady` in the provider block reflects whether `BOLETE_KV` is attached with the methods the store needs (`get`, `put`, `delete`, `list`). Provider mode currently reports capability data only. The dashboard functions mount no slot registration API. The env names `VANT_RELAY_MAIL_CONNECTORS`, `EMAIL_ADMIN_TO`, `PURELYMAIL_SMTP_USER`, and `PURELYMAIL_SMTP_APP_PASSWORD` are declared in the provider module, but no dashboard route reads them yet. Leave them unset.

## Rotate keys or turn the relay off

### Rotate the gate key

1. Run `vant relay gate` on the pod host. The new key is printed once and persisted in the pod config.
2. Update `VANT_RELAY_GATE_KEY` in Pages settings for Production and Preview.
3. Redeploy.
4. Update every external signer that sends to `POST /api/r/relay` or the pod `/relay` route.
5. Check `/api/r/capabilities` again: `gateReady` must be true.

The old key stops verifying as soon as the new deploy is live. Requests signed with the old key get 401.

### Rotate the e2e channel key

1. Run `vant relay channel` on the pod host to generate and persist a new channel key. The old key stops opening rides.
2. The dashboard cannot fetch the new key from caps or any door. Create a pairing voucher and redeem it again to bind the new key into the browser profile and tab.
3. Check `/chain` after a request. A sealed ride should answer from the sealed lane. If it fails over, read the refusal reason.

### Turn the relay off

Remove or unset `VANT_RELAY_ENABLED`, or set it to `0`. Redeploy. The capabilities route and relay route then answer 404, and settings cards show the relay off. On the pod side, stop serving with:

```bash
vant config set relay.enabled false
```

Then restart the pod boot. This build has no `vant relay off` verb.

## Escalate with evidence

When a relay problem may be an incident, preserve evidence before rotating keys or deleting rows. Read [Dashboard Runbook: Incidents and Evidence](/vant/dashboard/runbook-incident) and the general [Incident Response](/vant/operations/incident-response) page. The app audit inbox holds auth and bridge events for two weeks. The pod audit ledger holds the pod's own events and is the authority for pod actions.

## Related

- [Dashboard Runbook: Sign-in and Seats](/vant/dashboard/runbook-auth)
- [Dashboard Runbook: Connection](/vant/dashboard/runbook-connect)
- [Dashboard Runbook: Incidents and Evidence](/vant/dashboard/runbook-incident)
- [The Relay](/vant/operations/relay)
- [The Relay Playbook](/vant/operations/relay-playbook)
- [Multi-Guest Auth](/vant/security/multi-guest-auth)
- [Dashboard Enterprise Guide](/vant/dashboard/enterprise)
