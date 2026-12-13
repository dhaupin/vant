---
version: 0.8.6
permalink: /security/fuzzing
layout: default
title: Parser Fuzzing
nav_order: 138
description: A seeded fuzz sweep over the ten parsers that take outside input, what each outcome class means, the one finding it has open, and the honest limits of a fixed budget.
---

# Parser fuzzing

A parser is where an attacker's bytes become a program's data. This page covers the sweep that feeds those parsers bad input on purpose, and says plainly what it does and does not prove.

## Who is fuzzed

Ten parsers take a value from outside the trust boundary. Each one is fed a small valid corpus plus seeded mutations of it.

| Parser | Entry point | Hostile input reaches it from |
|---|---|---|
| `yaml-parse` | `format.parse(text, {format:'yaml'})` | a brain file, a config, a skill |
| `json-parse` | `format.parse(text, {format:'json'})` | state files, manifests |
| `detect` | `format.detect(text)` | the format guess before any parse |
| `regex-pattern` | `regex-safety.compilePattern(source)` | a webhook filter, a rule pattern |
| `filter-expr` | `regex-safety.validateFilterExpression(expr)` | an inbound event filter |
| `glob` | `regex-safety.globToRegExp(glob)` | path and event globs |
| `barcode` | `geometry/projection.parseBarcode(code)` | a code from a printed label |
| `canonical` | `state/canonical.decode(buf)` | a signed payload from a peer |
| `semver` | `node-support.parse(version)` | `engines.node`, a peer's version claim |
| `fold-address` | `geometry/fold.unpackAddress(packed)` | a cell index read from a packet |

## The four outcomes

The sweep grades the answer to one question: when the input is bad, what does the parser do?

| Class | Meaning | Counted as |
|---|---|---|
| `typed` | the throw carries a string `code` | the contract |
| `ok` | no throw, and the value passes the parser's own sanity check | the contract |
| `untyped` | a throw with no `code` (a raw `TypeError` is not a refusal) | finding |
| `silent` | no throw, but a value a caller can never act on | finding |
| `slow` | one case over the 50 ms bound | finding |

A `silent` result is the worst of the three. A caller cannot tell success from garbage, so it stores the garbage and carries on.

## What one run measures

Default budget, seed `0x5eed1e55` (1592598101), 200 cases per parser, 2000 cases, about 0.36 s:

```text
  yaml-parse      cases  200  ok  200  typed    0  untyped 0  silent 0  slow 0
  json-parse      cases  200  ok  200  typed    0  untyped 0  silent 0  slow 0
  detect          cases  200  ok  200  typed    0  untyped 0  silent 0  slow 0
  regex-pattern   cases  200  ok  167  typed   33  untyped 0  silent 0  slow 0
  filter-expr     cases  200  ok  199  typed    1  untyped 0  silent 0  slow 0
  glob            cases  200  ok  200  typed    0  untyped 0  silent 0  slow 0
  barcode         cases  200  ok   88  typed  112  untyped 0  silent 0  slow 0
  canonical       cases  200  ok   40  typed  160  untyped 0  silent 0  slow 0
  semver          cases  200  ok  200  typed    0  untyped 0  silent 0  slow 0
  fold-address    cases  200  ok  108  typed    0  untyped 0  silent 92  slow 0
```

Every 5th case is the valid corpus entry itself. Without that row, a parser that refused everything would score as perfectly typed, and the sweep would not notice that it also refuses good input.

`format.parse` answers with `{data, error, chain}` and does not throw for a bad document: the refusal is the `error` field, which is why `yaml-parse` and `json-parse` show `ok` for mutated input. That is a deliberate contract, and the sweep grades it as one.

## The one open finding

`unpackAddress()` does not validate its argument. `unpackAddress('abc')` returns `{face: NaN, localCell: NaN}`; `unpackAddress(-1)` returns a negative face. There is no typed refusal, so a packet that carries a bad cell index becomes a bad cell index in memory, and every later comparison against it is false rather than refused.

The fix is a few lines in `lib/geometry/fold.js`: refuse a non-integer or out-of-range `packed` with `E_FOLD_OVERFLOW` before the division. It is recorded in the sweep's `KNOWN` table with that reason instead of being hidden, because it is a separate change to a file this work did not own.

`KNOWN` is not an ignore list. `--check` exits 1 on any finding that is not in it, and pin F7 fails if a `KNOWN` entry goes stale, so a fixed finding cannot leave its excuse behind.

## Reproducing a failure

A finding prints the seed, the case index and a 16-character sha256 of the input:

```text
FINDING fold-address silent: non-finite-face (92x, seed 1592598101, case 2, input bc0804121d4fb508)
```

The same seed and case rebuild the same input. The sweep is deterministic: pin F2 asserts that two runs of the same seed and budget produce identical findings and counts, and pin F3 asserts a second seed stays clean too, so the result is not one lucky sample.

```bash
node scripts/fuzz-parsers.js                      # 200 cases/parser, seed 0x5eed1e55
node scripts/fuzz-parsers.js --check              # same, KNOWN-only findings, exit 1 otherwise
node scripts/fuzz-parsers.js --parser barcode --cases 500 --seed 7 --json
node scripts/fuzz-parsers.js --list
```

Reproducibility by seed also means a run is reproducible in CI, where the log is the only artifact.

## What this cannot prove

- **A fixed budget is not continuous fuzzing.** 2000 cases is a sample. Coverage-guided fuzzing (libFuzzer, AFL) explores code paths; this sweep explores input shapes. It finds a parser that mishandles a shape, not one that mishandles a branch.
- **The corpus is hand-written.** Six valid samples per parser, chosen by reading the code. A parser whose valid grammar is larger than the corpus is fuzzed from the wrong start.
- **`sane()` is a guess.** For four parsers a predicate decides whether a returned value is usable. It catches a non-finite number and a negative index. It cannot tell a wrong answer from a right one.
- **The `slow` bound is per case, not per total.** It catches a pathological input. It does not catch a case that is 40 ms fast 50 times.
- **The sweep is not in CI yet.** `--check` is a command, not a workflow step; `package.json` and `.github/**` were outside the files this change owned. A scheduled job that runs `--check` with a rotating seed is the next step.

## Pins

`tests/fuzz-parsers.test.js` grades the grader: the real sweep is clean, it is deterministic, a second seed stays clean, an untyped throw is reported, a coded throw is the control that is not reported, the known finding is produced and recorded, a removed `KNOWN` entry opens the finding, every parser accepts at least one valid case, and the CLI exits 0, 2 and 2 on the tree, a bad argument and an unknown parser.
