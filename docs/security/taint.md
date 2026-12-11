---
version: 0.8.6
permalink: /security/taint
layout: default
title: Content Taint
description: Ingested content carries its provenance, and untrusted content may inform the agent but may never authorise an action.
nav_order: 91
---

# Content taint

Better sanitising does not stop prompt injection. Taint does. Untrusted
content may inform the agent, but it may not authorise an action.

## The marker

`lib/taint.js` defines `vant.taint/1`:

```js
{ schema, taint: { source, trust, fetchedAt }, value }
```

`trust` is a closed ladder: `untrusted` to `verified`. An unreadable marker
degrades to `untrusted`.

Two carriers exist:

- `mark(content, opts)` and `carrier()` build the frozen envelope. It survives
  a JSON round trip.
- `markInPlace(object, opts)` attaches a non-enumerable symbol and keeps a
  weak set. The object's shape and its JSON do not change, and deleting the
  field cannot launder the taint.

## The runtime law

`assertAuthority(value, action)` throws `E_TAINT_AUTHORITY` when the value is
marked untrusted. The operator clears it out of band:

```js
const cleared = taint.verify(value, { by: 'operator' });
```

`verify` returns a new verified carrier. The original stays tainted, so the
evidence does not disappear.

Additive by design: a value with no marker keeps today's behaviour, so the law
bites only where provenance is known.

## Marked seams

- `lib/network.js` `fetchJson` marks the parsed body, with `{ taint: false }`
  as an opt-out.
- MCP results. `_executeTool` returns a tainted result inside an explicit
  carrier, so the provenance crosses the JSON wire to the next caller. A result
  that carries no taint keeps its exact shape. The scan is bounded at four
  levels, so content buried deeper than that is not carried.
- Memory writes. `memory.remember()` and `memory.state()` store the record on
  the row under `taint`, and a read re-attaches the marker to the value and
  reports the record beside it. `memory.find()` returns `taint` on each tainted
  row. The stored value is a sanitized copy, so the record is the durable half
  of the pair.

## Not marked, and named so the gap is visible

- `lib/webhooks.js` payload dispatch
- Crew relay messages
- Tool ARGUMENTS. A value passed back into a tool is checked against the schema,
  not gated by taint.
- `memory.learn()` text bodies. A string cannot hold the marker; use
  `taint.carrier()` for anything that must cross a boundary.
- Raw `network.fetch` text bodies. `fromFetch()` builds the carrier and no
  caller opts in yet.

## Pins

`tests/taint-authority.test.js` (14 pins). Replacing only the
`assertAuthority` early return turns six refusal pins red and leaves the four
controls green. T10 and T11 grade the memory row round trip, and T12 grades the
MCP carrier at four levels of nesting. The crashtest row `taint-authority`
grades the refusal, the JSON survival and the operator re-statement.
