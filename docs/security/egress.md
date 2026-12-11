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

## Named gaps

- `lib/embedders/openai.js` still calls `fetch` with no deadline. A hung
  provider blocks the embed. This belongs to the clock and bulkhead work.
- Outbound prompt bodies in `web/` are outside this module.

## Pins

`tests/egress-filter.test.js` (14 pins). Reverting only the embedder wiring
turns the planted-token pin, the AWS-key pin and the typed-refusal pin red.
