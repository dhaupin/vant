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

## Quarantine at rest (vant#582)

A row records `source`, `trust` and `sessionId` beside the value, so a later
session can ask where a memory came from and who wrote it. A write whose value
carries untrusted provenance lands `quarantined: true` on the row. The content
is still readable, and it cannot authorise: the record re-attaches on every
read, so `taint.assertAuthority` refuses it.

```bash
vant memory provenance <id|key>   # source, trust, session, quarantine verdict
vant memory distrust <pattern>    # quarantine rows by source (glob, * allowed)
```

A distrust rule is durable and applies in both directions: rows already stored
are re-marked and saved, and a later write from a matching source lands
quarantined. A rule also covers an operator-verified row, so trust in one value
does not outvote the source. The rule list is an install-wide durable state row
(`taint-distrust-rules`).

Provenance survives the memstruct round trip. `memory.exportRows()` writes the
semantic rows as a `memstruct@1` store with the record body carrying the row,
and `memory.importRows()` keeps `taint` and `quarantined` on the way in. A
quarantined row cannot be laundered into a trusted one by exporting it.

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

`tests/taint-authority.test.js` (15 pins) grades the value-level law, and
`tests/memory-provenance.test.js` (13 pins) grades the row-level half: the
quarantine flag at rest, `provenance`, `distrust`, the CLI exit codes, the
memstruct round trip, the module facade, workspace naming and `clearType()`.
Removing the `quarantined` write in `remember()` flips P1; removing the rule
check in `_isQuarantined` flips P4 and P6. Replacing only the `assertAuthority`
early return turns six refusal pins red and leaves the four controls green.
T10 and T11 grade state and remembered rows, and T12 grades the MCP carrier at
four levels of nesting. The crashtest row `taint-authority` grades the refusal,
the JSON survival and the operator re-statement.
