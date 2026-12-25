---
version: 0.8.6
permalink: /security/streams
layout: default
title: Streams and Upgrades
nav_order: 85
description: A protocol upgrade is a second door. It authenticates with the route's own rule before any socket opens, and it has no surface here until one ships with caps.
---

# Streams and Upgrades

A `Connection: Upgrade` request does not go through the request handler. That is
the whole problem: every control on an HTTP route - input validation, the rate
limit, the credential gate, the CORS verdict, the escrow spend - lives on the
request path, and an upgrade leaves that path.

## What was measured

On `10b3824e`, `lib/server.js` registered one handler and no `'upgrade'`
listener. Node then fell back to the request handler, so an upgrade to the REST
door was answered as an ordinary request:

| request | before |
|---|---|
| upgrade, no credential, `--auth` on | 401, no `code` in the body |
| upgrade, wrong `x-api-key` | 401, no `code` in the body |
| upgrade, `Bearer vguest_…` | 401 (read as a missing api key) |
| upgrade, valid `x-api-key`, `GET /mcp/events` | 404 from the router |

No `101` was ever written, so nothing streamed. The chain ran only because the
door had no streaming route at all. One `server.on('upgrade', …)` would move the
request off `_handleRequest` for good, and with it the whole chain - and there
was no upgrade policy for that route to inherit.

## The rule

`lib/upgrade-policy.js` is one gate, applied by `lib/server.js`
`_handleUpgrade()` before a byte of stream exists.

| case | status | code |
|---|---|---|
| auth required, no credential | 401 | `E_UPGRADE_UNAUTHORIZED` |
| auth required, a bearer or habitat token | 403 | `E_UPGRADE_FORBIDDEN` |
| auth required, invalid `x-api-key` | 401 | `E_UPGRADE_UNAUTHORIZED` |
| authorised, and no streaming route registered | 501 | `E_UPGRADE_NO_SURFACE` |

The credential rule is the **route's** rule, not the MCP door's: `x-api-key`
validated by `Auth.validateApiKey`, exactly what `_handleRequest` accepts. A
guest token is a credential the MCP door honours and this door does not, and the
403 says so instead of reading the token as a missing key.

The refusal is written on the raw socket and the socket is closed - no `101`, no
stream, no partial answer. The body is built from the verdict, so a refusal
never echoes what the caller sent.

## The caps

A streaming route is a long-lived connection, so it carries limits. Any route
that accepts an upgrade must wrap the socket in `upgradePolicy.guardStream()`:

| cap | default | on breach |
|---|---|---|
| messages per connection | 1000 | socket destroyed, reason `messages` |
| bytes per connection | 1 MiB | socket destroyed, reason `bytes` |
| connection duration | 10 min | socket destroyed, reason `duration` |
| idle between messages | 60 s | socket destroyed, reason `idle` |

The caps are module constants on purpose. A cap an operator can raise per
install is a cap that ends up raised to zero. An unusable override (zero,
negative, not a number) refuses `VAF_INPUT_INVALID` instead of falling back to
the default.

## Where the live board actually is

`GET /mcp/events` on the MCP door is the live tap the dashboard renders. It is a
**plain authenticated request** that streams `text/event-stream`, not a protocol
upgrade, and it carries its own discipline: the `/mcp/exec` credential rule when
`mcp.requireKey` is on, dashboard families only, sanitized payloads, a 32
connection pod cap, per-connection event and byte caps, and guest and operator
seat tokens re-verified at every beat so a mid-stream revoke ends the stream.

That is why this door refuses an authorised upgrade with a pointer instead of
opening one: the surface exists, and it is not behind an upgrade.

## Structural gate

`tests/upgrade-auth.test.js` U10 scans every `.js` file under `lib/` and `bin/`
for an upgrade handler (`.on('upgrade'`, `writeHead(101`, `101 Switching
Protocols`). Each match must consult `lib/upgrade-policy`. The gate fails on a
handler that does not, so a streaming route cannot ship with its own idea of who
may connect. The scan is graded itself: a planted handler is seen, and a comment
naming the shape is not enough to pass.

## What this does not cover

- **No re-verification mid-stream.** A credential is checked at connect time. A
  revoked api key keeps an established connection until the caps end it. Only the
  MCP event tap has a per-beat re-check.
- **No depth or feature parity with the HTTP chain.** An upgrade runs the
  credential gate and the caps. It does not run VAF over a body (there is no
  body) or charge escrow per message.
- **No protocol-upgrade streaming route ships today.** The 501 is deliberate: a
  connection nobody implemented is worse than a refusal that names the surface
  which does exist.

Pin suite: `tests/upgrade-auth.test.js` (11 pins; U1-U4 discriminate, U5 is the control, U6-U9 drive the caps on a live socket, U10 is the structural gate, U11 proves an unusable cap set refuses).
