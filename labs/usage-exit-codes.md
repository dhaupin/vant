# Usage exit codes — the split, the law, and the sweep

> Written 2026-12-04 by the usage-exit-code lane, on `axolotl` `ff3e22a9`.
> The 0.8.6 memo recorded this as "one house decision, then a sweep". The
> decision already existed; the sweep was seven times larger than the memo
> estimated.

## The law (it was already written)

`AGENTS.md`, round 10 ("an unknown verb is not a success"):

> Usage errors exit 2, EXCEPT when the argument is `-h`/`--help`/`help` (help is
> a successful request) and except a bare `<cmd>` (help with no verb).
> `cli-smoke` caught the first version of this patch - it pins `--help exits 0`
> for all 135 runnable CLIs - which is exactly the control a fail-closed change
> needs.

> Law: an exit code is a verdict surface. `default: help()` is a silent success;
> a help print is not an acknowledgment that the verb exists.

`docs/operations/scenario-playbook.md` states the same contract for its verbs:
`0` ok, `1` typed lib error, `2` usage error. So no owner call was needed here:
the law is the decision, and the outliers are simply bins that predate it.

## The census (before the sweep)

Measured on `ff3e22a9` with `grep -n "process\.exit(" bin/*.js` plus a
shape scan of every `exit(1)` whose enclosing 3-line window names a usage
condition:

| value | sites | meaning |
|---|---|---|
| `process.exit(0)` | 225 | success (help included) |
| `process.exit(1)` | 533 | runtime failures **and** ~270 usage refusals |
| `process.exit(2)` | 40 | the compliant bins (era, export, market, config, islands, events, keys, backup, prune, horcrux, play, snapshot, teams, universe, scenario, vant) |
| `process.exit(3)` | 4 | a few narrow verdicts (unchanged) |

The memo's "17 bins exit 2, the rest exit 1 (40 sites)" undercounted the
outliers by roughly 7×: 40 is the number of compliant **sites**, not the number
of refusals still exiting 1. Real usage-shaped refusals exiting 1: **270,
across 83 bins** out of 135.

## The shapes swept

Only a usage refusal changes. The six matched shapes, and how many sites carry
them after the sweep (including bins that already complied):

| shape | rule | sites |
|---|---|---|
| usage text | `console.error/log('Usage: …')` within 3 lines of the exit | 280 |
| unknown verb | `Unknown subcommand/action/verb/option` | 12 |
| usage helper | a `default:` branch calling `usage();` | 4 |
| invalid enum value | `Invalid mode`, `Invalid branch name`, `must be read\|write` | 5 |
| missing input | `nothing on STDIN`, `Path required` | 1 |
| flag without a value | `--x requires a value` | 1 |

Deliberately **not** swept (13 sites): a block that also names a runtime
condition — `not found`, `Not registered`, `failed`. Those are runtime
failures that happen to print a command shape next to the error (e.g.
`stego.js`'s `Input image not found` followed by its usage line). They keep
exit 1.

Also untouched, because it is a verdict and not a usage error: an `rls` /
`system` **DENIED** answer still exits 1 (`vant rls allow grant <res>`), and the
`habitat can` controls that answer ALLOWED/DENIED are unchanged. What changed
there is only the invalid-mode refusal (`habitat can delete …`), which the
round-9 fix already called "a usage error" — it now uses the law's code.

## The result

After the sweep: `process.exit(2)` = **310** sites (40 pre-existing + 270
swept), `process.exit(1)` = **263** (down from 533, the remaining 13 being the
exempt runtime blocks plus everything that was always runtime). `--help` was
not touched anywhere; `cli-smoke`'s "`--help` exits 0 for every bin" pin is
still the control.

## The pin

`tests/cli-usage-exit.test.js` (6 pins, 3 discriminating):

- **U1** is a *shape* scan, not a count: no bin may carry a usage window
  followed by `process.exit(1)`, with the runtime-condition exemption written
  into the scan. This is what stops the split from reopening one bin at a
  time.
- **U2/U3/U4** grade the real door: `vant cache get` → 2, `vant cache
  frobnicate` → 2, `vant habitat can delete …` → 2.
- **U5/U6** are the controls the law demands: `--help` → 0, and a runtime
  failure (`vant agents info nobody-here`) → 1.

Verified discriminating: restoring `bin/cache.js` from `axolotl` flips U1/U2/U3
red (3 passed / 3 failed); restored, 6/6.

Two existing pins encoded the old split and now assert the law: the `R9-3`
`habitat can delete|garbage` pins (`tests/rls-op-classification.test.js`, exit 2)
and `tests/remote-cli.test.js`'s s3 unknown-option pin (exit 2). Both are
behaviour-preserving where it matters — "must not print ALLOWED", "must name
the unknown option" — and only the code changed.

## A cross-lane bug this lane found

`cli-defaults` D3 ("no bin crashes on a bare invocation") failed on the freshly
landed health patch: `lib/health-report.js` `_backupCheck` returned
`data.brains` as the **array** on the findings branch and as its **length** on
the all-clear branch, so `lib/health-human.js`'s `for (const b of 1)` threw
`TypeError: number is not iterable` and bare `vant health` crashed on a healthy
tree. Fixed here (one shape always; the count moved to `brainCount`) and pinned
as **H13** in `tests/health-report.test.js` — it fails pre-fix with
"data.brains must be the array of rows, got number".

## Suites run (all green)

`cli-usage-exit` 6, `health-report` 16, `cli-defaults` 7 (117 bins),
`rls-op-classification` 16, `remote-cli` 7, `cli-smoke` 3,
`cli-unknown-subcommand` 13, `bin-truthfulness` 3, `cli-census` 17,
`cli-arg-shapes` 5. ESLint clean on every touched test and on
`lib/health-report.js`.

Not run here (the house rule for this campaign): the full wall. The sweep is
270 single-token edits in 83 bins, so a whole-wall run is the integration
proof the CI shards will give.
