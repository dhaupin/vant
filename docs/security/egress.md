---
version: 0.8.6
permalink: /security/egress
layout: default
title: Egress Filter
description: Every outbound model-provider body is scanned for credentials and redacted before the request leaves the process.
nav_order: 90
---

# Egress filter

Inbound redaction protects the screen. Egress redaction protects the wire. An
agent that summarizes "the config" can put a token into a provider request, and
nothing in the pipeline noticed before this filter.

## Modes

`lib/egress-filter.js` resolves one verdict per provider:

```text
explicit override > VANT_EGRESS_MODE > egress.<provider> > egress.mode > redact
```

| Mode | Behaviour |
|---|---|
| `allow` | Send the body unchanged, do not scan it, and write no audit row |
| `redact` | Replace each match with `[REDACTED:<category>]` |
| `block` | Refuse a known credential with `E_EGRESS_BLOCKED` |

Set it per provider with the CLI:

```bash
vant config egress redact openai
vant config egress block
```

## Where it runs

The only live model-provider request builder in this tree is
`lib/embedders/openai.js`. The filter runs on the assembled body in `generate`
and `generateBatch`, before the transport is called. A JSON body is walked by
value, so a token nested in a field is found.

Mesh send, webhook delivery and relay are not model providers and are not
filtered.

## The audit row

Each filtered call writes an `egress:filtered` row with the provider, the
action, the mode, the outcome, the match count and the categories. It never
records the value and never records its length.

## False-positive budget

Entropy needs 32 or more characters, at least two character classes and 4.2
bits per character. Hex cannot reach 4.0, so a sha256 address survives. Prose
cannot form a 32-character candidate. A random base64 key scores about 5.5 and
is caught. The accepted cost: an opaque base64 nonce is redacted too, and that
is a finding, not a block.

## Header values (the relay boundary)

The relay builds no caller-supplied header. `relaySend` sends a fixed
`content-type` plus the HMAC signature (a hex value), and `relay.hop` forwards
only `content-type` to the origin. The one place a caller-built header map
reaches the wire is `network.fetch(headers)`, which the relay, the webhook
sender and the adapters all ride.

`lib/header-value.js` grades that map before the dial:

```text
name   RFC 7230 token (ALPHA / DIGIT / !#$%&'*+-.^_`|~), <= 256 chars
value  HTAB / SP / 0x21-0x7E / 0x80-0xFF, <= 8192 chars
```

A CR, LF, NUL, DEL or any other C0/C1 byte is refused `E_HEADER_INVALID`
(HTTP 400) before DNS and before the socket opens. The refusal names the
header, never echoes the value, and prints the name with control characters
replaced, so a refusal cannot split a log line.

Measured on the pre-fix tree: Node already refused a CRLF at the transport, but
as a raw `TypeError` (`ERR_INVALID_CHAR` / `ERR_INVALID_HTTP_TOKEN`), and the
peer received zero requests. No injected header ever left the process; the fix
adds the typed refusal and this written grammar.

Pins: `tests/header-splitting.test.js` (H1, H2, H3, H5 and H6 flip pre-fix,
H4 is the control that no over-reach was added, H7 is a shape guard).

## The pod's own response headers

The same grammar grades the headers the pod ANSWERS with. Before this, every
`res.setHeader` / `res.writeHead` in `lib/server.js` handed its name and value
straight to Node, which refused a control character with a raw
`ERR_INVALID_CHAR`; the door's catch read that as a 500 fault, so an operator
could not tell a malformed header from a break, and nothing named the header
or the option that produced it.

Two grading points:

- **Boot.** The security header map and each CORS allowlist entry (emitted
  verbatim as `Access-Control-Allow-Origin`) are graded in the `Server`
  constructor. A bad option refuses construction with `E_HEADER_INVALID` and
  `details.where` naming the option (`server.securityHeaders`,
  `server.corsOrigins`), before a port is bound.
- **The set point.** `_guardResponseHeaders(res)` wraps `setHeader` and
  `writeHead` at the door's mouth, so a route or middleware that builds a
  header from request input is graded too. A refusal is the same typed error
  and the header never reaches Node. Uncaught, it answers HTTP 400 with
  `code: E_HEADER_INVALID` - never a 5xx fault.

A header set after `res.headersSent` is not graded: Node refuses it anyway
(`ERR_HTTP_HEADERS_SENT`) and no byte of it can be emitted, so there is
nothing left to split.

Measured on the pre-fix tree: a CORS entry with a CRLF was accepted and served;
a route's bad header threw `ERR_INVALID_CHAR` (Node's code, not ours); and the
same header uncaught answered `500 {"error":"Internal error"}` with no `code`.
Pins H8, H9 and H11 (`tests/header-splitting.test.js`) flip on those three;
H10 is the control that a legal route header and the security map still reach
the wire.

## TLS policy (vant#663)

Verification is on, and there is no switch to turn it off.

Measured on the tree before the fix (`10b3824e`): nothing under `lib/` or `bin/`
set `rejectUnauthorized` to false, read `NODE_TLS_REJECT_UNAUTHORIZED`, or read
a `strictSSL` flag. The "some code paths may disable it" half of the report was
false. What was missing was a path for a peer signed by a private CA, a typed
refusal when verification fails, and a gate.

### The gate

`tests/tls-policy.test.js` T1 scans `lib/` and `bin/`. It grades the code, not
the prose: comments are stripped first (T2 proves the scanner still catches
planted code and ignores a comment that names the shape). The gate fails on:

- `rejectUnauthorized` set to false
- `NODE_TLS_REJECT_UNAUTHORIZED`
- `strictSSL`
- a `checkServerIdentity` override
- a pinned `secureProtocol`
- a weak `ciphers` list

The allow-list is empty. An exception must land with its reason and its test.

### A private CA: `VANT_CA_BUNDLE`

```bash
export VANT_CA_BUNDLE=/etc/vant/private-ca.pem
```

The bundle ADDS anchors to the default roots. It cannot remove them. It is
graded before Node sees it:

- a regular file, 4 MiB or smaller
- at least one `CERTIFICATE` PEM block
- every block parses as an X.509 certificate

A file holding a key (the usual mistake) refuses and names the block type. It
never echoes key material. The file's size and mtime are the cache key, so a
repaired or rotated bundle is picked up without a restart.

### Refusals

`NETWORK_TLS_REFUSED` is the one code. `reason` names the wall:

| reason | when | socket |
|---|---|---|
| `verify` | the peer chain did not verify | opened, then refused |
| `ca-bundle` | the bundle cannot be used | never opened |

A `ca-bundle` refusal does not count against the peer's circuit breaker: the
fault is local, and one bad path must not open every origin's circuit.

### Proxy

Vant implements no proxy tunnel of its own. A proxy is the runtime's job, and
it is measured (Node 24.22, loopback proxy):

- with `NODE_USE_ENV_PROXY=1` and `HTTPS_PROXY` set, `https.request` tunnels
  through the proxy - the proxy received `CONNECT <host>:<port>`.
- without the flag, `HTTPS_PROXY` is ignored - the connection went direct and
  the proxy saw nothing.
- `fetch()` is NOT covered, even with the flag - the request went direct. Any
  outbound call that uses global `fetch` bypasses a configured proxy.
  `lib/embedders/openai.js` is one.

Verification stays ON across a tunnel. A proxy that terminates TLS is trusted
through its CA: put that CA in `VANT_CA_BUNDLE`. Never disable verification to
make a proxy work.

`NODE_EXTRA_CA_CERTS` also adds anchors, but Node reads it once at process
start and this tree cannot report it. `VANT_CA_BUNDLE` is the supported path:
it is graded, reported by `network.tlsPolicy()`, and rotated live.

### Not covered

- Certificate pinning (SPKI pin sets) is not implemented. A CA anchor is the
  boundary.
- A proxy that terminates TLS is trusted through its CA, not detected. Vant
  cannot tell such a proxy from the real origin.
- Node reads `NODE_USE_ENV_PROXY` at startup. Vant does not re-read it.

## Named gaps

- ~~`lib/embedders/openai.js` calls `fetch` with no deadline.~~ Closed in
  vant#814: both POST sites ride one `_post()` helper that passes
  `AbortSignal.timeout(this.timeoutMs)` (30s default, `timeoutMs` option) and
  answers a typed `NETWORK_TIMEOUT` instead of leaking the raw DOMException.
  Pinned by `tests/embedder-deadline.test.js` E1 against a real loopback server
  that accepts and never answers; E2/E3 are the answer and 500 controls.
- Outbound prompt bodies in `web/` are outside this module.

## Pins

`tests/egress-filter.test.js` (21 pins). Reverting only the embedder wiring
turns the planted-token pin, the AWS-key pin and the typed-refusal pin red.

`tests/tls-policy.test.js` (8 pins, #663). On the pre-fix tree (`10b3824e`) T3
refuses with the raw `DEPTH_ZERO_SELF_SIGNED_CERT`, T4 (bundle ignored), T5 and
T6 (no bundle read at all) and T8 (`tlsPolicy` absent) fail; T1, T2 and T7 are
the gate, the scan guard and the plain-http control, and they hold on both
trees.
