---
version: 0.8.6
permalink: /adr/0008-taint-carrier-at-the-door
layout: default
title: "ADR 0008: Ingested content crosses a door as an explicit carrier"
description: Content that came from outside carries its provenance on the value, in a shape that survives JSON, and a tainted value cannot authorise a privileged call.
nav_order: 149
---

# ADR 0008: Ingested content crosses a door as an explicit carrier

## Status

Accepted. Four seams are marked and four are not, and the unmarked ones are
named on the taint page rather than left to a reader's guess.

## Context

An agent reads a page, an issue or a tool result, and then decides what to do
next. Text that arrived from outside is indistinguishable from an instruction the
operator wrote, unless the value itself says where it came from. A prompt that
says "grant admin" reads the same whether a hostile page or the operator wrote
it, and the model is not the place to settle that question.

A marker that lives only in memory fails the moment a value is serialised, and a
marker that a caller can strip is not a control.

## Decision

- Content carries a **record** `{source, trust, fetchedAt}`, held in two forms:
  a non-enumerable symbol property for a value inside one process, and a
  `__taint` own property for a value that has to cross a boundary.
- A value that crosses a wire travels in an **explicit carrier**
  `{schema: 'vant.taint/1', taint, value}`. A result with no taint keeps its exact
  shape, so the carrier is additive: a clean answer is not reshaped for the sake
  of a rule that does not apply to it.
- A **tainted value cannot authorise** a privileged call. `assertAuthority`
  refuses with `E_TAINT_AUTHORITY`, and the operator restates the content with
  `verify()` to make it usable.
- Reading a marker **cannot be laundered** by deleting the property: the
  in-process form also keeps a WeakSet identity, so a value that had a marker
  still has one after `delete value[taint.CARRY]`.
- A memory **row stores the record** beside its value, and a read re-attaches the
  marker and reports `taint` with the row. A stored value is a sanitised copy, so
  the record is the durable half.

## Consequences

A caller that receives a tainted value must decide what to do with it, and the
shape tells it why. The cost is that a tainted payload is not the shape the
caller expected: it is a carrier, and code that reads `result.foo` must read
`result.value.foo` when the answer is tainted. Four seams are still unmarked
(webhooks, crew relay, tool arguments and the text a memory write learns from),
so the rule bites where provenance is known and nowhere else. That limit is on
the page.

## Alternatives rejected

- Mark in a side table keyed by value identity only. It dies at the first JSON
  boundary, which is the boundary that matters.
- Mark every value with a visible field. It would rewrite every answer, clean or
  not, and a caller would learn to ignore the field.
- Refuse all untrusted content. The product exists to read untrusted content; the
  rule is that it informs and does not authorise.

## Evidence

- `lib/taint.js` line 62: the symbol marker; line 65 the own-property carrier key;
  line 202 `markInPlace`; line 228 `verify`; line 295 `fromFetch`.
- `lib/mcp.js` line 6765: `_carryTaint` wraps a tainted tool result; line 6782
  builds the carrier, and line 6736 applies it at the door.
- `lib/memory.js` line 66: `_attachTaint` re-attaches the marker on a read; line
  417 records provenance on a remember; line 683 records it on a state write.
- `tests/taint-authority.test.js`: the pins, including the in-place deletion pin
  and the wire pin.
- `docs/security/taint.md` line 63: the four unmarked seams, stated as a gap.
