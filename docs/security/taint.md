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

## Marked seams, and gaps

Marked: `lib/network.js` `fetchJson` marks the parsed body, with `{ taint:
false }` as an opt-out.

Not marked, and named here so the gap is visible:

- `lib/webhooks.js` payload dispatch
- MCP tool results and tool arguments
- Crew relay messages
- Memory writes carrying taint
- Raw `network.fetch` text bodies. A string cannot hold the marker, so
  `fromFetch()` exists and no caller opts in yet.

## Pins

`tests/taint-authority.test.js` (10 pins). Replacing only the `assertAuthority`
early return turns six refusal pins red and leaves the four controls green.
The crashtest row `taint-authority` grades the refusal, the JSON survival and
the operator re-statement.
