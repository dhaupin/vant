---
version: 0.8.6
permalink: /security/red-team-log
layout: default
title: Red-team log
nav_order: 129
description: The published red-team rounds - each finding with its fix commit, the test that pins it, and a status a reader can check.
---

# Red-team log

> A fix is a claim until the evidence is open. This page publishes the last two rounds of attacks on Vant, and every row names the commit that fixed it and the test that fails without the fix.

The engineering memory in `AGENTS.md` records what each round learned. This page is the external half: what was attacked, what broke, what changed, and where a reader can prove it. `scripts/red-team-log.js` checks every row - the commit must resolve with `git cat-file -e`, the pin must name a `tests/*.js` file that exists, and every pin id the row names (`W6`, `D1`, `M14`) must still appear in that file. `tests/red-team-log.test.js` pins the gate.

## How to read a row

`Status` is one of three answers. **fixed** means the code changed and a pin fails without it. **accepted gap** means the behaviour is a stated limit with a tracked issue. **open issue** means the report is still being worked.

`Fix commit` is the merge point a reader can open, not the first draft. `Pin` names the suite and the pins that grade the behaviour; a pin that passes without the fix is not counted here.

## Round 86 - 2026-12-12

Scope: the four named gaps from round 85, closed in the same files, plus five more security-0.9 issues (`69373cb1` and `460db416`). The round's own law was that a gap you named must be closed by name: the health row and the file writers for a newer layout, the pod's response headers, the model-provenance surface, and the daily cap's whole-day window all moved from "named" to "pinned".

| ID | Finding | Issue | Status | Fix commit | Pin |
|---|---|---|---|---|---|
| R86-1 | A tree written by a newer binary is read-only in the store too, and the health row fails instead of answering "no pending migrations" | #656 | fixed | 69373cb1 | `tests/layout-write-refusal.test.js` W6, W7 |
| R86-2 | The pod's own response headers are graded before the response is committed; an uncaught one answers 400 with `E_HEADER_INVALID` | #664 | fixed | 69373cb1 | `tests/header-splitting.test.js` H8, H11 |
| R86-3 | Model provenance has an operator surface (the model pin, list and verify commands) and the export bundle carries `provenance.json` inside the hash chain | #631 | fixed | 69373cb1 | `tests/model-provenance.test.js` M9, M14 |
| R86-4 | The install-wide daily cap counts the whole day, rolls at a stated UTC offset, and refuses an unusable boundary | #635 | fixed | 69373cb1 | `tests/escrow-daily-cap.test.js` D7, D8 |
| R86-5 | TLS verification is on and cannot be turned off; a private CA bundle is graded before Node sees it | #663 | fixed | 69373cb1 | `tests/tls-policy.test.js` T1 |
| R86-6 | PR text cannot reach a `run:` block; the gate extracts every expression with a real file and line | #673 | fixed | 460db416 | `tests/workflow-injection.test.js` W1 |
| R86-7 | No release lane restores a cache a pull request can write | #675 | fixed | 460db416 | `tests/release-cache.test.js` C1 |
| R86-8 | The security defaults are an inventory with a file and line per row, and the pin fails when a row no longer matches the code | #687 | fixed | 460db416 | `tests/security-defaults.test.js` D1 |
| R86-9 | The data-flow map names every outbound call site, its destination, its data class and its opt-out | #688 | fixed | 460db416 | `tests/data-flow-map.test.js` |

Accepted gap this round did not close: model provenance is self-attestation. Vant has no language-model call site, so the ledger proves who claimed which model and when, not what the provider served. Wave v13 later made strict provenance the default (caller/declared self-attestation is refused unless `VANT_MODEL_GATEWAY_REQUIRED=0`), while the remaining limit stays in `docs/security/egress.md`; a field named `provenance` must not be read as proof of service.

## Round 85 - 2026-12-12

Scope: four issues in parallel (`83a629de`), and the four gates the wave itself tripped. Each finding was measured on the tree before it was changed; the counts below are the changelog's measured pins, not estimates.

| ID | Finding | Issue | Status | Fix commit | Pin |
|---|---|---|---|---|---|
| R85-1 | An older binary refuses a newer brain layout at the write seam, and `vant doctor` prints both versions with READ-ONLY and exits 1 | #656 | fixed | 83a629de | `tests/brain-layout-downgrade.test.js` D1, D3 |
| R85-2 | One header grammar where the wire is built: name and value are graded before DNS, and the refusal is typed instead of a raw `ERR_INVALID_CHAR` | #664 | fixed | 83a629de | `tests/header-splitting.test.js` |
| R85-3 | A decision row can name its model; a changed version appends a drift row before the row that revealed it | #631 | fixed | 83a629de | `tests/model-provenance.test.js` |
| R85-4 | An install-wide daily cap that a per-task budget cannot lift; the debit past the cap is refused with the day and the headroom | #635 | fixed | 83a629de | `tests/escrow-daily-cap.test.js` |
| R85-5 | The four gates the wave tripped: a shorthand return key the bin-truthfulness gate could not see, a registered knob missing from `config.example.ini`, a raw throw in a store reader, and a catch census that re-baselined to its measurement | - | fixed | 83a629de | `tests/catch-census.test.js` |

The named gaps round 85 left - the health `migration` row, the file-level brain writers, and the pod's response headers - are rows R86-1 and R86-2 above. Closing them by name is what round 86 was for.

## What this page does not claim

This log starts at round 85. Earlier rounds have `CHANGELOG.md` rows and `AGENTS.md` history, but they are not published here yet, and this page does not imply that the absence is a clean record.

A row's `fixed` status says the behaviour is pinned in this tree. It does not say that every deployment upgraded, and it does not replace an advisory: the private report path and the severity clock live in [Advisories](/vant/security/advisories).

No external report has been published as an advisory yet (checked on 2026-12-13: zero published advisories on the repository). No external credit is published; the project credits reporters only with consent and after a fix, as described on [Security Advisories](/vant/security/advisories).
