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
explicit override > VANT_EGRESS_MODE > egress.<provider> > redact
```

| Mode | Behaviour |
|---|---|
| `allow` | Scan and record, change nothing |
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

Pins: `tests/header-splitting.test.js` (7 pins; H1, H2, H3, H5 and H6 flip
pre-fix, H4 is the control that no over-reach was added, H7 is a shape guard).

## Named gaps

- `lib/embedders/openai.js` still calls `fetch` with no deadline. A hung
  provider blocks the embed. This belongs to the clock and bulkhead work.
- Outbound prompt bodies in `web/` are outside this module.
- The pod's own response headers are built from boot options
  (`_securityHeaders` in `lib/server.js`); a control character in that config
  is still graded by Node per request, not by `lib/header-value.js`.

## Pins

`tests/egress-filter.test.js` (14 pins). Reverting only the embedder wiring
turns the planted-token pin, the AWS-key pin and the typed-refusal pin red.
