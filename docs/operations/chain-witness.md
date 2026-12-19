---
version: 0.8.6
permalink: /operations/chain-witness
layout: default
title: Chain Witness
description: A per-process counter that proves the security chain ran for each MCP tool call, so a refactor cannot quietly bypass it.
nav_order: 87
---

# Chain witness

The MCP security chain is `pipeline.run`, which runs sandbox, VAF, QoS and escrow for every tool call (the sandbox step is the capability check). In an earlier round this chain was dead code: a refactor orphaned it, every door call bypassed it, and no test noticed because the tools still worked. The chain witness is the property that makes a repeat visible.

## What it counts

`lib/chain-witness.js` holds process-wide counters:

| Counter | Meaning |
|---|---|
| `chains` | Entries into `pipeline.run` or `runChain` |
| `toolCalls` | Dispatches seen by `_executeTool` |
| `writeCalls` | Dispatches classified as writes |
| `settledCalls` | Dispatches that returned or threw |
| `chainedCalls` | Settled dispatches whose own `pipeline.run` ran |
| `inFlight` | Dispatches currently inside their chain call |

`verdict()` is pure. It grades `chainedCalls / settledCalls` as 1:1 and answers `0/0` when nothing has completed, which is a pass, not a missing control.

## The runtime law

`_executeTool` measures the witness delta across its own `pipeline.run` call. A delta of zero means the dispatch ran with no sandbox capability, VAF, QoS or escrow gate. It then throws typed `CHAIN_WITNESS_FAILED` and writes a `security:chain-witness-failed` audit row.

The delta is at least one, not exactly one. A handler may call `pipeline.run` itself, so a stricter test would refuse a correct call.

Only returned calls count. A `vant_health` call reads the deep report while it is inside its own chain call, so an in-flight dispatch is not evidence of a bypass.

## Reading it

`vant health` prints the ratio:

```text
🔗 Security chain: ✓ no MCP tool call in this process yet (0/0, ok)
```

The row fails and names the count when a settled call skipped the chain. `--json` carries the same row.

## Pins

`tests/chain-witness.test.js` (12 pins) grades the counter, the refusal, the health row and the in-flight case. Removing only the delta check turns the bypass pin red. Removing only the health gate turns the two health pins red.

The crashtest row `chain-witness-bypass` grades the verdict function and the registered refusal code. It does not drive a live door dispatch: that needs the MCP shim to report witness counters, and it is not wired.
