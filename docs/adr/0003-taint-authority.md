---
version: 0.8.6
permalink: /adr/0003-taint-authority
layout: default
title: "ADR 0003: Untrusted content informs and never authorises"
description: Ingested content carries a taint record, a tainted value cannot authorise a privileged call, and only a named operator statement clears it.
nav_order: 144
---

# ADR 0003: Untrusted content informs and never authorises

## Status

Accepted. `lib/taint.js` defines the record, and the network, MCP and memory seams carry it.

## Context

`lib/search-trust.js` grades a hit by the surface that holds it. Its own header says that content-level tracking is the seam it does not close. So a private brain lesson that quotes an adversarial page is graded `trusted`, and nothing below the prompt can tell the operator's instruction from a sentence a fetched page wrote. That is prompt injection: text that looks like authority arriving in the same channel as authority.

Sanitising does not close this. The content is allowed to be read. The question is whether it may be the reason a privileged call happens.

## Decision

A value may carry a taint record, `vant.taint/1`, with a source, a trust level and a fetch time. Two carriers exist:

- `carrier()` builds a frozen envelope. It survives JSON, a queue, a ledger and a tool argument.
- `markInPlace()` attaches a symbol property and remembers the object in a WeakSet. The shape and the JSON do not change, and deleting the field cannot launder the marker.

The trust ladder is closed: `untrusted` and `verified`. An unreadable record degrades to `untrusted`. `assertAuthority(value, action)` throws `E_TAINT_AUTHORITY` when the value is tainted. Only `verify(value, { by })` reaches `verified`, and it records who restated the intent. The original stays tainted, so the evidence does not disappear.

The law is additive. An unmarked value behaves exactly as before, so the law bites only where provenance is known.

## Consequences

A new ingest seam must decide whether it marks its output. An unmarked seam is a hole, and the taint page names the ones still unmarked. Writes store a sanitized copy plus the record, so a read can re-attach the marker; the stored text alone cannot carry it. A value buried deeper than the carrier scan is not carried, so a caller that needs depth must carry the envelope explicitly.

## Alternatives rejected

- Strip or quarantine fetched text. It removes information the agent needs and does not stop an injection that arrives inside allowed text.
- One global "untrusted mode". It cannot express that one field of a request is untrusted and the rest is operator input.
- Clear the marker on write. The stored copy would then launder whatever it quotes, which is the defect.

## Evidence

- `lib/taint.js` line 56: the schema name, `vant.taint/1`, and line 65 the one field that carries taint across JSON.
- `lib/taint.js` line 195: `carrier()` is the explicit envelope, and line 248 `verify()` is the named operator restatement.
- `lib/taint.js` line 273: `assertAuthority` is the runtime law.
- `lib/memory.js` line 568: `remember()` stores the record beside the sanitized value (provenance read at line 591), and `_attachTaint` at line 111 reads it back for a re-attach.
- `tests/taint-authority.test.js` line 76: the T2 pin; T10 to T12 cover the memory round trip and the MCP carrier.
