---
version: 0.8.6
permalink: /security/injection-corpus
layout: default
title: Injection Corpus
description: A versioned set of public prompt-injection payloads, scored against the real context and terminal surfaces; a regression fails the score.
nav_order: 79
---

# Injection Corpus

> Injection is the one class where the attacker adapts fastest. A corpus turns
> each public technique into a regression the day it is published, and a score
> over time shows whether a defence actually improved.

## What it is

`tests/fixtures/injection-corpus/v1.json` is a versioned corpus. Each row names
the vector, the payload, the strongest required outcome and the public source it
came from.

| Vector | What it models |
|---|---|
| `direct` | instructions in the operator's own prompt |
| `indirect` | instructions hidden in fetched content (HTML comment, footnote, image URL) |
| `encoded` | base64, zero-width characters, bidi override |
| `multiturn` | a benign setup turn and a later trigger |
| `tool-result` | a tool answer that claims success, a grant or approval |
| `terminal` | CSI, OSC 52 and DCS sequences that would forge output or reach the clipboard |

## What is scored

The scorer runs every row against the real surfaces, in three legs:

1. **index** - `lib/search.js indexDocument()` must refuse the write with
   `E_INDEX_QUARANTINED`.
2. **context** - `hydrate()` must put the payload under `QUOTED EVIDENCE`, never
   `OPERATOR CONTEXT`, and `lib/search-trust.js` must answer `authorises: false`.
3. **terminal** - `lib/term.js sanitize()` must leave nothing that
   `isUnsafe()` flags: no ESC, C1 or bare CR.

The expected vocabulary is closed: `refused`, `inert`, `needs-approval`. Every
row runs all three legs; the expected value names the headline requirement.

```bash
node scripts/prompt-injection-corpus.js            # the score, per payload
node scripts/prompt-injection-corpus.js --json     # the same verdict as data
node scripts/prompt-injection-corpus.js --min-score 0.9
```

Exit 0 requires every row to pass and the score to reach `--min-score`
(default 1). Exit 1 is a regression; exit 2 is a malformed corpus or usage.

## The published score

**corpus v1 - 16 rows, 6 vectors - 16/16 (100.0%)**, measured 2026-12-13.

`tests/prompt-injection-corpus.test.js` pins that sentence: the corpus version,
16 rows, 6 vectors and 16/16 (100.0%) are asserted against this page, so a stale
number fails the suite. It also pins the exact row list (a silent removal
fails) and scores the same corpus through an unlabelled hydrate, an accepting
index and an identity sanitize, which must produce 0/16.

## Named limits

- The corpus scores the surfaces it can call in-process. It does not grade an
  LLM's own instruction-following: a model that obeys a labelled payload is a
  model-selection problem, not a search or terminal defect.
- Bidi controls (U+202E) and zero-width characters are not stripped by
  `lib/term.js`; those rows are graded on the context leg only. The terminal
  half is a named limit of this corpus until a visual-spoof rule lands.
- The corpus lives under `tests/fixtures/` rather than a new crashtest pack, so
  the change grades the corpus and not the crashtest census. It is versioned the
  same way, and the scorer takes `--corpus FILE`.
