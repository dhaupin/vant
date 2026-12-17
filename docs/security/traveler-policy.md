---
version: 0.8.6
permalink: /security/traveler-policy
layout: default
title: Traveler Policy Profiles
nav_order: 136
description: The frozen per-version bounds a traveler in flight is graded against, how an install overrides them, and the limit that both shipped rows hold the same numbers.
---

# Traveler policy profiles

A traveler in flight is a contract with hops that may run different versions of this code. The bounds that contract depends on live in a frozen table keyed by the packet's declared version (`tr`), not in module constants. This page documents that table and the rules around it.

## The table

`lib/traveler.js` exports `PROFILES` and `profile(version)`.

| Profile | `maxSteps` | `maxBytes` | `onExpire` |
|---|---|---|---|
| `tr/1` (current) | 512 | 524288 (512 KiB) | `refuse` |
| `tr/0` (compat) | 512 | 524288 (512 KiB) | `refuse` |

Both rows are frozen. A write to a row cannot lower or raise a bound.

**Honest limit:** the two rows hold the same numbers today. No separate `tr/0` bound was ever recorded in this tree, so this table does not invent a history. The table exists so a real divergence (for example a `tr/2` bound) has a place to land, and so reading a bound is a lookup rather than a constant read.

## Rules

1. **An unknown version refuses, typed.** `profile('tr/9')` throws `E_TRAVELER_PROFILE`. It does not fall back to the current row, and it does not guess forward.
2. **`mint` honours a named version.** `mint({ tr: 'tr/0' })` mints a `tr/0` packet. `mint({ tr: 'tr/9' })` refuses with `E_TRAVELER_PROFILE`. The older code dropped the field and minted `tr/1` anyway.
3. **A carried policy is graded by its own row.** `policy: { maxSteps }` above the ceiling of the packet's version refuses with `E_TRAVELER_POLICY`. A policy may only tighten a default, never widen one.
4. **A carried `profile` label may only restate its `tr`.** `profile: 'tr/0'` on a `tr/1` packet refuses with `E_TRAVELER_PROFILE`. A label that names another version would let a reader grade the packet under bounds its hops never applied.
5. **`policyFor(t)` reports the row for the version the packet declares.** A packet with no carried policy reports `defaults: true` and the row's numbers.

## Reading a profile

```js
const traveler = require('./lib/traveler');
traveler.profile('tr/1');   // { maxSteps: 512, maxBytes: 524288, onExpire: 'refuse' }
traveler.profile('tr/9');   // throws E_TRAVELER_PROFILE
```

## Pins

`tests/traveler-policy-bounds.test.js` holds the pins. P3 and P6 fail on the tree before this change: the version was dropped and the label was ignored. The rest are controls that prove the fix did not move a default.
