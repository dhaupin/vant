---
version: 0.8.6
permalink: /operations/posture-metrics
layout: default
title: Posture Metrics
description: Refusal counts by code, module and actor from the audit ledger, plus the chain-witness ratio.
nav_order: 76
---

# Posture metrics

`lib/posture-metrics.js` counts what the audit ledger already records: refusals by code, by module and by actor, over a time window, plus the chain-witness ratio. `vant security metrics` prints it; `scripts/metrics-report.js` is the same entry point for a checkout without the CLI route. There is no second trail: the ledger in `lib/audit.js` is the only source.

```bash
vant security metrics --since 7d
vant security metrics --since 24h --json
vant security metrics --since 30d --prometheus

# same entry point without the CLI route
node scripts/metrics-report.js --since 7d --json
```

Exit codes: `0` report printed (whatever the verdict), `1` a bad window or usage, `2` the ledger exists but could not be read. A torn ledger is a refusal, never an empty report.

## What counts as a refusal

A row is a refusal when it carries a house-shaped `data.code` (`GATE_RATE_LIMIT`, `E_RULE`, ...), or when its `action` names a refusal (`:blocked`, `:denied`, `:revoked`, `:malformed`, `:corrupt`, ...). A refusal with no machine code is counted under `UNCODED` - a row, not a hole. The code buckets always add up to `refusals`.

- module: `data.module`, else `data.moduleName`, else `data.site`, else the action family (`vaf:blocked` -> `vaf`)
- actor: `data.actor`, else `data.agent`, else `data.user`, else `data.by`, else `unknown`

## The verdict

| window state | verdict | `suspicious` |
| --- | --- | --- |
| no readable rows in the window | `blind` | `1` |
| rows, but zero refusals | `suspicious` | `1` |
| at least one refusal | `live` | `0` |

Zero refusals is not success. A gate that stops refusing is a gate that stopped running, which is how the round-3 dead-code class looks from the outside. An empty window is `blind`, which is also not success.

## Chain witness

`chainWitness(rows)` reports how many rows carry a 16-hex digest (`hashed`) and how many name a predecessor (`chained`), with `ratio = hashed / rows`. It is evidence, not a gate: a ratio below 1 says the trail in this window is not the chained one.

## Coverage of the security modules

The posture also depends on the pins behind each module. `npm run lint:coverage-floor` measures function coverage for nine security-critical modules from V8 process coverage and fails when one drops under its measured floor:

| Module | Measured | Floor |
| --- | --- | --- |
| `lib/delegation.js` | 100.0% | 98% |
| `lib/taint.js` | 96.4% | 94.4% |
| `lib/memory.js` | 85.3% | 83.3% |
| `lib/escrow.js` | 59.2% | 57.2% |
| `lib/network.js` | 49.2% (CI runner; 55.4% local) | 47.2% |
| `lib/audit.js` | 36.9% | 34.9% |
| `lib/server.js` | 26.3% | 24.3% |
| `lib/sandbox.js` | 21.6% | 19.6% |
| `lib/mcp.js` | 9.5% | 7.5% |

The floor is the recorded measurement less two points, so a refactor that removes a covered path fails instead of passing quietly. A floor looser than that allowance is refused as `FLOOR_TOO_LOOSE`. The gate, the metric and the current numbers are on [the coverage floor page](/vant/testing/coverage-floor).

## JSON shape

`--json` prints the frozen report from `aggregate()` plus `source` and label counts. The values below show the shape; they are from an earlier window:

```json
{
  "source": "models/private/<brain>/.audit.json",
  "schema": "vant.posture-metrics/1",
  "window": { "spec": "7d", "since": "...", "until": "...", "seconds": 604800 },
  "rows": 1741,
  "undated": 0,
  "malformed": 0,
  "refusals": 244,
  "verdict": "live",
  "suspicious": false,
  "byCode":   { "UNCODED": 215, "STATE_LOCK_HELD": 29 },
  "byModule": { "grant": 189, "state": 29, "escrow": 24, "event-wiring": 2 },
  "byActor":  { "unknown": 244 },
  "caps":     { "code": 40, "module": 20, "actor": 20 },
  "chain":    { "rows": 1741, "hashed": 1741, "chained": 455, "ratio": 1 },
  "counts":   { "code": 2, "module": 4, "actor": 1 }
}
```

`rows` counts readable rows inside the window. `malformed` counts rows this module cannot read at all (any date), and `undated` counts readable rows with no parseable timestamp. Neither is folded into `rows`: a number the window cannot justify is a lie.

## Label caps (this is the metric-bomb guard)

Every label value comes from a row, and rows carry user input (an actor id, a module name). A distinct value per request mints a new time series, so a scrape target becomes a memory leak. `aggregate()` keeps at most:

- `MAX_CODE_LABELS` = 40 codes
- `MAX_MODULE_LABELS` = 20 modules
- `MAX_ACTOR_LABELS` = 20 actors

The rest fold into one `other` bucket. A value that is not a safe label (no quotes, no newlines, at most 64 characters of `A-Za-z0-9._:@/-`) becomes `invalid`. The cap and the fold are pinned (`M8`, `M8b`, `M9`).

## Prometheus text - and the endpoint that does not exist

`renderPrometheus(report)` returns exposition text (format 0.0.4):

```text
# posture: vant.posture-metrics/1 window=7d since=... until=... verdict=live
# HELP vant_security_refusal_code_total Refusals by code (uncoded rows are a code, not a hole).
# TYPE vant_security_refusal_code_total counter
vant_security_refusal_code_total{code="UNCODED"} 215
vant_security_refusal_code_total{code="STATE_LOCK_HELD"} 29
vant_security_refusal_module_total{module="grant"} 189
vant_security_refusal_actor_total{actor="unknown"} 244
# TYPE vant_security_refusals_total gauge
vant_security_refusals_total 244
vant_security_chain_witness_ratio 1
vant_security_posture_suspicious 0
```

**No HTTP route serves this.** `vant#610` asks for an optional `/metrics`, and that route is an operator decision, not a library default: a metrics door is an unauthenticated read of your security posture, so it must be off by default, loopback-bound, and opened deliberately. The text is here; the door is yours to hang. The REST door already binds loopback by default (`VANT_SERVER_BIND`), and `lib/server.js` refuses plaintext on a non-loopback bind - use those rules if you serve it.

## A measured snapshot

7-day window, 2026-12-17 on this checkout:

| metric | value |
| --- | --- |
| rows in window | 128 |
| refusals | 2 |
| verdict | `live` |
| coded refusals | 2 (`STATE_LOCK_HELD`) |
| uncoded refusals | 0 |
| chain witness | 128/128 digests, 128 name a predecessor |
| actor labels | 1 (`unknown` - no row in the window names an actor) |

The numbers move with use; rerun the report for the current window. `UNCODED` stays a bucket because a refusal without a machine code is still a refusal: attach a code at the refusing site instead of making the report guess one.

## Not done here

- No CI job. The report exits 0 on any verdict on purpose; a gate that fails on `suspicious` would fail every quiet week. If it is gated, gate the `suspicious`-on-a-busy-window case only.
- No per-tenant breakdown: the ledger is per brain, and multi-brain aggregation reads several ledgers (not attempted).
