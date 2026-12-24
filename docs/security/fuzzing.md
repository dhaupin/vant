---
version: 0.8.6
permalink: /security/fuzzing
layout: default
title: Parser Fuzzing
nav_order: 138
description: A seeded fuzz sweep over the sixteen parsers that take outside input, what each outcome class means, the one finding it has open, the crash it found and closed, and the honest limits of a fixed budget.
---

# Parser fuzzing

A parser is where an attacker's bytes become a program's data. This page covers the sweep that feeds those parsers bad input on purpose, and says plainly what it does and does not prove.

## Who is fuzzed

Sixteen parsers take a value from outside the trust boundary. Each one is fed a small valid corpus plus seeded mutations of it.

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
| `stego-png` | `stego._pngScan(buf)` | the image `stego.decode()` reads from disk |
| `stego-svg` | `stego.decodeSvg(text)` | an SVG stone from any sender |
| `stone-frame` | `carriers.decode('stone', frame)` | the boot stone envelope, verbatim |
| `stone-resealed` | `carriers.decode('stone', frame)` over a **recomputed seal** | an attacker's body: the seal is not a secret |
| `traveler-packet` | `traveler.verify(obj)` + `schemaRize(obj)` | a packet decoded off the wire |
| `webhook-signature` | `webhooks.verifySignature(payload, sig, secret)` | a sender-controlled signature header |

`stone-resealed` exists because the first stone row alone would only ever grade the seal. Anyone can compute `sha256('stone|' + ctext)`, so the hostile body that matters is one carrying a **correct** seal; that is the row the packet grammar behind it is measured on.

`vant.config.js` is **not** in this sweep. It is executed in a `vm` with `codeGeneration` off and a 1 s timeout, and its contract ("parse this file, never host code") is pinned in `tests/audit-round4.test.js`. Re-executing hostile JavaScript in-process 200 times per run is a worse trade than that pin, and a `vm` escape cannot be contained by the process that ran it.

## The four outcomes

The sweep grades the answer to one question: when the input is bad, what does the parser do?

| Class | Meaning | Counted as |
|---|---|---|
| `typed` | the throw carries a string `code` **this tree chose** | the contract |
| `ok` | no throw, and the value passes the parser's own sanity check | the contract |
| `untyped` | a throw with no code, or with a Node `ERR_*` code | finding |
| `silent` | no throw, but a value a caller can never act on | finding |
| `slow` | one case over the 50 ms bound | finding |

A `silent` result is the worst of the three. A caller cannot tell success from garbage, so it stores the garbage and carries on.

`ERR_*` is an `untyped` finding on purpose. A Node system error is the platform's, not the product's: the caller cannot branch on it, and the message describes an offset rather than a policy. The sweep learned this the hard way; see the next section.

## The crash this sweep found and closed

A PNG whose signature and IHDR **header** are present but whose IHDR body is truncated (16 bytes total) threw a raw `RangeError: ERR_OUT_OF_RANGE` out of `stego._pngScan`, and therefore out of `stego.decode()`:

```text
FINDING stego-png untyped: The value of "offset" is out of range. It must be >= 0 and <= 12. Received 16
        (20x, seed 1592598101, case 5, input 14463a37223c3105)
```

The chunk length was readable and the fields were not, so `buffer.readUInt32BE` answered with a system error. Measured on the pre-fix tree: 20 of 200 cases, every one a truncation inside IHDR. `lib/stego.js` now refuses a short IHDR chunk with `STORAGE_FORMAT_INVALID` before reading a field, and the same seed and case is `typed` on this tree. Pin F12 replays it.

The finding also exposed a defect in the **grader**: `classify()` accepted any string `code` as a refusal, and a `RangeError` carries `ERR_OUT_OF_RANGE`, so 20 raw crashes scored as `typed` and the sweep stayed green over them. The check now rejects a `ERR_*` code, and pin F11 grades that.

## What one run measures

Default budget, seed `0x5eed1e55` (1592598101), 200 cases per parser, 3200 cases, about 0.23 s:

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
  fold-address    cases  200  ok   75  typed  125  untyped 0  silent  0  slow 0
  stego-png       cases  200  ok   29  typed  171  untyped 0  silent 0  slow 0
  stego-svg       cases  200  ok  200  typed    0  untyped 0  silent 0  slow 0
  stone-frame     cases  200  ok   14  typed  186  untyped 0  silent 0  slow 0
  stone-resealed  cases  200  ok   12  typed  188  untyped 0  silent 0  slow 0
  traveler-packet cases  200  ok  183  typed   17  untyped 0  silent 0  slow 0
  webhook-signature cases  200  ok  200  typed    0  untyped 0  silent 0  slow 0
```

Every 5th case is the valid corpus entry itself. Without that row, a parser that refused everything would score as perfectly typed, and the sweep would not notice that it also refuses good input. Pin F9 fails if any parser refuses all of its corpus, which is why the stone corpus starts with a packet the tree itself mints.

`format.parse` answers with `{data, error, chain}` and does not throw for a bad document: the refusal is the `error` field, which is why `yaml-parse` and `json-parse` show `ok` for mutated input. That is a deliberate contract, and the sweep grades it as one.

## The finding this sweep recorded, and closed

`unpackAddress()` did not validate its argument. `unpackAddress('abc')` returned `{face: NaN, localCell: NaN}` and `unpackAddress(-1)` returned a negative face: a packet that carries a bad cell index became a bad cell index in memory, and every later comparison against it was false rather than refused.

It is fixed (round 351, T1073). `lib/geometry/fold.js` now refuses a non-integer or out-of-range `packed` with `E_FOLD_OVERFLOW` before the division, which is the same contract `packAddress` already enforced on the way in, and the `fold-address` row moved from `ok 108 / silent 92` to `ok 75 / typed 125` with zero silent answers. Pins F6/F6b/F6c assert the refusal, F6d-F6f assert the round trip and the last valid cell still decode, and the `KNOWN` table is now empty.

`KNOWN` is not an ignore list in either direction. `--check` exits 1 on any finding that is not in it, and it also exits 1 on an entry the sweep no longer produces (pin F14), so a fixed finding cannot leave its excuse behind - that is how this one was found to be closed rather than assumed.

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

- **A fixed budget is not continuous fuzzing.** 3200 cases is a sample. Coverage-guided fuzzing (libFuzzer, AFL) explores code paths; this sweep explores input shapes. It finds a parser that mishandles a shape, not one that mishandles a branch.
- **The corpus is hand-written.** Two to five valid samples per parser, chosen by reading the code. A parser whose valid grammar is larger than the corpus is fuzzed from the wrong start.
- **`sane()` is a guess.** For five parsers a predicate decides whether a returned value is usable. It catches a non-finite number and a negative index. It cannot tell a wrong answer from a right one.
- **The `slow` bound is per case, not per total.** It catches a pathological input. It does not catch a case that is 40 ms fast 50 times.
- **A clean sweep is silence, not proof.** The PNG crash was found by adding the image parser, not by a longer run of the ten that preceded it.
- **The sweep runs in a fixed lane.** The main wall runs the small-corpus `tests/fuzz-parsers.test.js`. The scheduled nightly lane runs `npm run fuzz` for the full `--check` sweep. A pull request does not run the full 3200-case sweep, and a fixed budget is still a sample, not continuous fuzzing.

## Pins

`tests/fuzz-parsers.test.js` grades the grader: the real sweep is clean, it is deterministic, a second seed stays clean, an untyped throw is reported, a coded throw is the control that is not reported, the known finding is produced and recorded, a removed `KNOWN` entry opens the finding, every parser accepts at least one valid case, a `RangeError` with a Node `ERR_*` code is `untyped` (F11), a truncated IHDR is a `VantError` and the case that found it is typed (F12), the six parsers this change added are in the registry (F13), and the CLI exits 0, 2 and 2 on the tree, a bad argument and an unknown parser.
