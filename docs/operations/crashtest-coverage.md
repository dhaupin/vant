---
version: 0.8.6
permalink: /operations/crashtest-coverage
layout: default
title: Crashtest Coverage
nav_order: 92
description: Which lib modules a crashtest pack row provably attacks, which are only reached through another module, and which have no attacker at all - derived by script, ratcheted by a baseline.
---

# Crashtest coverage

The crashtest engine attacks this tree from the outside. The packs do not cover every module, and until `scripts/crashtest-coverage.js` there was no artefact that said how far the attack reached.

## The map, measured

`node scripts/crashtest-coverage.js` prints this on the current tree:

| Row | Count |
|---|---|
| Packs | 33 |
| Attack rows | 395 |
| Distinct `lib/` names in pack sources | 116 |
| `lib/` modules graded | 271 |
| Directly attacked (a row names the module) | 115 |
| Reached only through an attacked module | 111 |
| Not reached at all | 45 |
| Coverage, direct (`direct / modules`) | 42.4% (115 / 271) |
| Coverage, total (`(direct + transitive) / modules`) | 83.4% (226 / 271) |
| Recorded in the baseline | 156 |

The script prints two percentages, rounded to at most one decimal. **Direct coverage** is `directly attacked / lib modules`: only a row that names the module counts, so this is the honest headline. **Total coverage** is `(directly attacked + transitive only) / lib modules`: it says what an attack touches at most, and it is printed so the stronger number cannot be mistaken for the row count. Both appear in the human output and as `coverage_direct_pct` and `coverage_total_pct` in `--json`; `tests/crashtest-coverage.test.js` recomputes them from the printed counts on every run.

Third-party code under `lib/vendor/` is out of scope: a row that attacks a vendored file grades the vendor, not vant.

## What each tier means

**Direct.** A pack source under `packs/public/` contains the text `lib/<path>.js`. This is the only evidence the script accepts as "a row attacks this module", because a row that never names the module cannot be graded against it.

**Reached through another module.** No row names it, but an attacked module requires it, directly or through a chain. A row reaches it as a side effect of a bigger attack. That is reported and is **not** counted as direct coverage: reach is not a row, so it appears only in total coverage.

**Not reached at all.** No row names it and no attacked module requires it. These 45 modules are the real gap. Most are provider connectors (`lib/connectors/python.js`, `lib/connectors/rust.js`, and so on), CLI-facing renderers (`lib/theme.js`, `lib/term.js`, `lib/onboard.js`), or recent additions that landed after the packs.

## The ratchet

`node scripts/crashtest-coverage.js --check` exits 1 when:

- a `lib/` module is in neither baseline tier (a new module landed with no attacker and nobody recorded the gap), or
- a baseline entry gained a direct row (remove it), or
- a baseline entry no longer exists (remove it).

So the uncovered count cannot grow by silence. It grows only by an edit that adds a module to the baseline, which a reviewer sees in the diff.

## Limits, named

- The script grades **names in pack text**, not execution. A pack that names a module in a comment and never imports it still reads as direct. The pins in `tests/crashtest-coverage.test.js` cover the derivation, not the row.
- "Reached through another module" is a `require()` graph walk. A dynamic `require()` or a lazy import inside a function is invisible to it, so a module can be reported as not reached while a row does reach it at run time.
- The baseline is a snapshot of the gap, not a judgement that 156 modules are safe to leave unattacked. It is the list to work down.
- The baseline records `lib/objects.js` and `lib/operator-capabilities.js` as transitive-only gaps (2026-12-16), so `--check` exits 0 on this tree. A pack row that names either module removes it from the baseline.
- Wiring `--check` into CI is a separate change: this page and the script land first, and the step belongs in `.github/workflows/test.yml` with a nightly run, not a per-PR gate, because a new module would otherwise block every branch.
