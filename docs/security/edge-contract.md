---
version: 0.8.6
permalink: /security/edge-contract
layout: default
title: Edge Contract
nav_order: 141
description: What the relay edge accepts, what it forwards, the credential it adds, and the bounds that stop a flood from becoming an outbound fan-out.
---

# The edge contract

Two components sit between a caller and the pod: the solo relay edge (`web/relay/functions/api/r/relay.ts`) and the local language sidecar (`lib/sidecar.js`). Both used to accept work without a stated bound. This page states the contract, and `tests/edge-contract.test.js` pins it.

## Relay edge

### What it accepts

- **Method.** `POST` only. Every other method answers `405` JSON `E_METHOD_NOT_ALLOWED` with `Allow: POST`, `x-content-type-options: nosniff`, `referrer-policy: no-referrer`, and `cache-control: no-store`.
- **Body.** At most 1 MiB. A declared `content-length` over the cap is refused before the body is read; a streamed body is read under the same byte cap and cancelled once the cap is crossed.
- **Authentication.** Two lanes, both mandatory:
  - `X-Signature-256`: HMAC-SHA256 hex over the raw body bytes, keyed by `VANT_RELAY_GATE_KEY`.
  - A complete seal in the payload (`{ ct, sig, ts }`) verified with the same verify set, for the keyless last mile.
  An envelope with neither lane is refused with `401` before any outbound call. A stale timestamp is `401`. A payload that carries a seal with a malformed shape (not `{ sig: string, ts: number }`) also answers `401`; only a validated complete seal is forwarded.

### What it forwards

A `relay.hop` envelope only. The payload names an explicit public `https` origin and a rooted path. `localhost`, `*.localhost` and single-label host names are refused along with private, loopback, link-local, IPv6 site-local (`fec0::/10`) and cloud-metadata addresses. The shared relay contract kit (`isPrivateIp`) and the pod network wall refuse the same IPv6 site-local block. A redirect answer (`3xx`) is never followed: the hop answers with a typed `E_RELAY_UPST` refusal. The forwarded body is `{ ct }`, or `{ ct, seal }` with the validated complete seal when the sender shipped one. Plaintext never hops. A client disconnect aborts the outbound fetch and frees the forward or stream slot. The SSE stream-through (`GET /api/r/events`) applies the same origin, path and redirect guards.

### The forward credential

Every forward carries `x-relay-forward`: HMAC-SHA256 hex over

```text
POST
<origin>
<path>
<forward body>
```

keyed by `VANT_RELAY_GATE_KEY`. A pod that trusts the relay verifies that digest with the same secret. The secret itself never rides upstream, and it is not written to a log.

### Bounds and the drop policy

| Bound | Value | On breach |
| --- | --- | --- |
| Forwards in flight | 16 | The next request waits |
| Forwards waiting | 64 | The next request is refused |
| Body | 1 MiB | `413` |
| Hop answer | 512 KiB (read while streaming, cancelled on overflow) | Typed `E_RELAY_UPST` in the ack |
| Hop timeout | 15 s | Typed `E_RELAY_UPST` in the ack |
| Live SSE streams in flight (solo) | 16 | The next stream is refused before any fetch |
| Pre-auth request budget | 120/min per client IP (`VANT_EDGE_RATE_PER_MIN`), 5000 buckets per isolate shared across both doors | 429 `E_EDGE_THROTTLED` with `Retry-After` and `retryAfterSeconds` before body read or HMAC |

The policy is **drop-new**. A request that was accepted is never silently dropped: it either runs or waits. Only a request that arrives when both bounds are full is refused, and that refusal is explicit:

```text
HTTP 503
Retry-After: 1
{ ok: false, code: "E_RELAY_QUEUE_FULL", inFlight: 16, queued: 64, retryAfter: 1 }
```

The bounds are per isolate. Workers isolates do not share memory, so this is a local backpressure valve, not a global rate limit. The platform's own concurrency is the outer bound.

The pre-auth budget keys on `CF-Connecting-IP` only. `X-Forwarded-For` is never read, and a request without the header shares one `local` bucket. The budget is spent before body parsing, signature or seal verification, and queue acquisition, so an unauthenticated caller cannot spend the isolate's body or HMAC work without limit. Both the hop and stream doors share the budget.

Live streams use a separate drop-new pool with no queue: at most 16 streams per isolate. A live stream can hold its slot indefinitely, so waiting streams would only build memory. The next stream answers `503` with `Retry-After: 1` and `{ ok: false, code: "E_RELAY_QUEUE_FULL", inFlight: 16, retryAfter: 1 }` before any upstream fetch. A slot frees when the stream ends, errors, or the client cancels; a client disconnect aborts the upstream fetch immediately.

### What it logs

One JSON line per forward, with fields only: `event`, `ok`, `status`, `ms`, and for a refusal the `code`, `inFlight` and `queued`. No body, no secret, no client identity.

## Local sidecar

`lib/sidecar.js` runs a language process on loopback with a per-instance token. Its eval queue is also bounded:

- one eval runs at a time (the language may capture process-wide streams);
- at most 64 wait (`maxQueuedEvals` overrides, default `DEFAULT_MAX_QUEUED_EVALS`);
- the next caller is refused with `E_SIDECAR_QUEUE_FULL` (HTTP 429 semantics, retryable). Drop-new.

The bound stops a retry storm from growing an unbounded promise chain in the pod's memory.

## What this contract does not claim

- The edge is stateless: no cross-request replay cache. The timestamp window is its memory; the byte-identical replay gate lives at the pod.
- The forward digest proves the relay sent the bytes. It does not prove the hop target is honest, and it does not replace the end-to-end seal.
- The sidecar token is a local control. It is not a network authentication scheme, because the process binds loopback.
