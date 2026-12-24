---
version: 0.8.6
permalink: /reference/escrow
layout: default
title: Escrow API
nav_order: 137
description: Vant's escrow layer - per-agent budgets, holds, approvals, quotas, circuit breakers, and the execute middleware that gates operations before they run. Plus the market integration and the multibrain stack status calls.
---

# Escrow API

> Escrow is Vant's **accountability layer**: every spend of authority -
> budget, quota, a hold on shared state - is recorded, checkable, and
> reversible. It is claims-not-cash: auditability between agents, not
> money movement.

Escrow is one of the middleware layers in the brain's chain (sandbox, vaf, qos, escrow). It answers one question before an operation runs: **may this agent afford this operation?** - where "afford" covers budget, rate, and circuit state, and the answer is recorded as events either way.

## The mental model

| Concept | What it is | Key calls |
|---------|-----------|-----------|
| **Budget** | Per-agent spend ledger (`spent`, `limit`, `available`) | `canSpend`, `recordSpend`, `Escrow#refund`, `Escrow#setBudgetLimit` |
| **Hold** | A named reservation with a timeout (default 5 min) | `hold`, `release`, `checkHold` |
| **Approval** | Gate for sensitive operations (`delete`, `admin`, `write:critical`) | `requestApproval`, `approve`, `checkApproval` |
| **Quota** | Per-agent, per-operation counters in a rolling window (default 1000/hour) | `checkQuota`, `Escrow#incrementQuota`, `Escrow#getQuota` |
| **Circuit** | Per-service breaker (threshold 5, exponential backoff) | `isOpen`, `Escrow#recordFailure`, `Escrow#recordSuccess` |

The default cost table: `read` 1, `write` 5, `delete` 10, `admin` 50. Costs are adjustable per operation with `Escrow#setCost(op, cost)` on an instance.

## A hold is a reservation, not a debit

This is the detail most callers get wrong:

> `escrow.hold(id, condition)` records a condition entry with a
> timeout. **It does not move budget.** The budget only moves when
> `recordSpend` runs.

The market integration relies on exactly this split (`lib/market.js`): `canSpend` compares `available >= amount` before a trade, the hold records the reservation, and the debit happens separately through `recordSpend`. If you need a true "reserve funds" semantic, do it the market's way: check, hold, then spend on success (or `refund` on failure).

### A hold expires on a duration, not on a wall reading (vant#639)

A hold's window is a **duration** - 5 minutes by default - and a wall clock can be moved by an NTP step, a VM resume or an operator. So each hold carries two deadlines, taken from one pair of samples when it is created:

| Field | Clock | Scope |
|-------|-------|-------|
| `timeout` | wall (`clock.nowWall()`) | absolute; the only half that survives a restart |
| `monoDeadline` + `monoOrigin` + `monoEpoch` | monotonic (`clock.nowMono()`) | in-process only; `monoEpoch` names the process that wrote it |
| `createdWall` | wall | the stamp another process compares against, to notice the wall went backwards |

`checkHold()` answers from the monotonic deadline when the row carries **this** process's epoch, because a `settimeofday` cannot move it. The wall reading is kept as the witness: when the two disagree by more than the clock guard's skew budget (5s), the answer carries `inconsistent: true` and `skewMs`, and one `escrow:hold:inconsistent` event names the hold. A row written by another process - or by an older binary, which carries no monotonic stamp - has no origin we can vouch for, so it answers from its absolute expiry; if its `createdWall` is in the future beyond the budget, the wall stepped back since it was written, and the check **refuses** (`E_CLOCK_UNTRUSTED`) instead of resurrecting the hold.

The store-load prune asks the same liveness rule, so a forward step can no longer delete a live hold, and `hold()` takes its deadline from `lib/clock` rather than `Date.now()`, so `clock.fake()` can move a hold in a test.

**The honest limit.** A monotonic origin dies with the process. A forward step across a restart is indistinguishable from a row that is simply old, so a hold carried across one keeps only the absolute expiry; the backward direction is caught by `createdWall`. Within one process, the instance that took the hold is not special - the stamp travels in the row, so a second instance in the same process reads it too. While the clock guard is untrusted (60s of monotonic time after a step), every hold answer refuses rather than guessing (vant#637).

## The execute middleware

The integration point used by callers that want one gate:

```javascript
const escrow = require('vant-os/lib/escrow');

// BEFORE: check every gate at once
const gate = await escrow.beforeExecute({
    agentId: 'my-agent',
    operation: 'write:critical',
    service: 'storage',
    cost: 5
});
// gate.allowed - false if ANY of: budget exceeded, quota exhausted,
// circuit open, legal gate blocked
// gate.results - the individual verdicts: { budget, quota, circuit, legal }

if (gate.allowed) {
    doTheWork();
    // AFTER: record spend, bump quota, feed the breaker
    escrow.afterExecute({
        agentId: 'my-agent',
        operation: 'write:critical',
        service: 'storage',
        cost: 5,
        success: true
    });
}
```

`escrow.execute(ctx)` is the strict variant used by the brain pipeline: same checks, but a denial **throws** `Escrow denied` (`ESCROW_DENIED`) instead of returning `allowed: false`.

Sensitive operations can require a human-style approval. (pass 251, issue #204) The lane is NOW ENFORCED and SINGLE-USE: the brain pipeline's escrow stage denies (typed `E_ESCROW_APPROVAL_REQUIRED`) any op whose name sits in `approvalRequired` unless the ctx carries a matching, unexpired `approvalId`, which the stage then CONSUMES. One approve authorizes exactly one execution, never a repeat.

```javascript
const req = escrow.requestApproval('delete', 'wiping stale topics');
if (!req.approved) {
    // ... someone (owner-side) calls:
    escrow.approve(req.approvalId, 'owner');
}
escrow.checkApproval(req.approvalId);  // { approved: true, operation: 'delete' }
// execution side:
escrow.consumeApproval(req.approvalId, 'delete');  // burned on success; reuse -> not_found
```

Enforcement semantics: `approvalRequired` entries match EXACTLY, or as anchored family globs (`write:*` covers `write` and `write:critical`; a plain substring `delete` no longer over-matches `note_delete_typo`). Approvals expire at consume time, so the TTL (`escrow.approvalTtlMs`, default 300000; `0` disables) turns a stale green light into an honest `expired` refusal.

## Workspace budgets (org pools)

Budgets can be scoped to a habitat workspace so agents, orgs, and teams draw from per-workspace pools instead of one flat global ledger:

```javascript
const escrow = require('vant-os/lib/escrow');
escrow.setWorkspaceBudget('org-acme', 500);          // org pool
escrow.setWorkspaceMemberLimit('org-acme', 'a1', 25); // member cap
escrow.workspaceCanSpend('org-acme', 'a1', 10);       // { allowed, poolAvailable }
escrow.workspaceRecordSpend('org-acme', 'a1', 10);    // debits member AND pool
escrow.listWorkspacePools();                          // [{ workspace, spent, limit, available }]
```

Semantics: a member spend debits TWO rows from ONE amount - the member's tracking row and the org pool. An org with 500 credits cannot fund 600 of member spends no matter how many members it has. Member caps persist and gate on every later draw; refunds restore member and pool rows together.

RLS (fail closed, pass 82 rules): draws scoped to a workspace the habitat has never heard of are refused (`unknown_workspace` / `E_UNKNOWN_WORKSPACE`). Setting a pool or member cap is an admin act: the caller names an `adminId` and the admin role is verified against the habitat registry for that workspace (never self-declared) - denial throws `RLS_DENIED`. A live habitat always enforces; when no habitat exists at all (bare library use) the gate passes, and `new Escrow({ enforceWorkspaceRLS: false })` opts out explicitly.

Market integration: `market.trade(listingId, buyerId, { workspace: 'org-acme' })` draws the buyer's workspace pool - the check at step 3 and the debit at the settle point are both pool-scoped. Trades without `context.workspace` keep using flat agent budgets unchanged.

## CLI

| Command | Description |
|---------|-------------|
| `vant escrow status` | Show held items, budget used, budget total |
| `vant escrow hold <id>` | Put an item in escrow |
| `vant escrow release <id>` | Release from escrow |
| `vant escrow list` | List escrow items |
| `vant escrow pool <ws> <amount>` | Set a workspace org-pool budget (admin-gated) |
| `vant escrow pool <ws>` | Show a workspace org-pool budget |
| `vant escrow cap <ws> <agentId> <limit>` | Cap a member's pool draw (admin-gated) |
| `vant escrow pools` | List all workspace pools |
| `vant escrow daily [<n>]` | Show or set the install-wide daily spend cap (0 = off) |
| `vant escrow reconcile [--since 1d]` | Local estimate vs provider usage per agent, with the variance (`--json` for the machine shape) |

Daily spend cap (vant#635): per-agent budgets bound one task; they cannot bound a thousand small tasks that each stay under their own limit. `escrow.setDailyCap(n, { by })` sets an install-wide ceiling on the sum of all debits in one spend day, persisted in `escrow.json` as `daily`/`dailyCap` so a restart does not reset it. The debit that would cross it is refused `E_DAILY_CAP_EXCEEDED` with `spent`, `cap` and `headroom`; the task's own budget is untouched. `vant escrow status` prints the headroom. Setting or raising the cap is audited: the `escrow:daily-cap` row is appended before the new value is accepted, and a row that cannot be written refuses the change (`E_ESCROW_CAP_UNAUDITED`).

The day total is written on EVERY debit, whether or not a cap is set, so a cap set at noon bounds the rest of the day against the whole day's spend. The residual: a debit recorded by a binary older than this one left no day total, and an escrow budget row carries a cumulative `spent` with no timestamps, so those debits cannot be reconstructed.

The window rolls at `escrow.dayReset` (env `VANT_ESCROW_DAY_RESET`), a UTC offset written `±HH:MM` and default `+00:00` (UTC midnight). The day key is the date of `wall clock + offset`, so every process agrees on it. An unusable value refuses the window with `E_ESCROW_DAY_RESET_INVALID`; it never falls back to UTC. An untrusted clock still refuses the window instead of opening a new day. Changing the boundary mid-day starts a new window: the row belongs to the day key it was written under.

## Usage reconciliation (vant#634)

A debit is a **local estimate**. The provider's own report is the fact, and nothing compared them before this pass, so a provider - or a retry loop - could consume more than the ledger charged while every surface read healthy.

`escrow.recordUsage(agentId, { estimate, actual, retries, operation, provider })` records both numbers per call as an `escrow:usage` audit row. The delta and the relative variance are computed (`variance: null` means the estimate was 0 and the cost was not - unbounded, not zero). A variance above the threshold writes a second `escrow:usage:variance` row carrying `code: E_ESCROW_USAGE_VARIANCE`, `module: lib/escrow` and `actor: agent:<id>`, which is exactly the shape `lib/posture-metrics.js` aggregates, so the variance appears in the posture report by code, module and actor with no second log. The threshold is `escrow.usage.varianceThreshold` (env `VANT_ESCROW_VARIANCE_THRESHOLD`), default `0.10`; an unusable value refuses with `E_ESCROW_VARIANCE_THRESHOLD` rather than falling back.

Retries are charged, not free. `recordSpend(agentId, amount, { retries })` debits `amount * (1 + retries)`; the same applies through `afterExecute({ cost, retries })`. A retry count that is not a whole number in 0..1000 refuses with `E_ESCROW_RETRIES_INVALID` before the ledger moves.

`escrow.reconcile({ since })` reads the audit ledger (the same source as posture metrics) and returns per-agent `calls`, `retries`, `estimate`, `actual`, `delta`, `variance` and the count of over-threshold calls. `vant escrow reconcile --since 1d` prints that table; `--json` prints the same object.

The honest limit: the provider usage is what the caller passes. A provider client that never reports its usage records nothing, and `reconcile` cannot invent it.

The companion market CLI (`vant market list | bid | trade | search | stats | get | bids`) rides on the same budget split described above. A lookup that answers `{ error: ... }` (an unknown listing, a refused trade) exits 1 with the refusal on stderr instead of printing the error object and reporting success.

## Multibrain and stack status

Escrow state is queryable per brain and across the whole stack:

```javascript
escrow.getBrainEscrowStatus();
// { budget, used } - for the CURRENT brain

escrow.setBrainQuota(500);   // set the current brain's budget
escrow.getStackEscrowStatus();
// { source: 'stack', brains: [...], byBrain: { vant: {...}, cairn: {...} } }
// walks the stack via pushBrain/removeBrain; a brain that errors
// gets { error } instead of taking the report down
```

Per-brain state means each brain in a stack carries its own accountability ledger - the same "the agent's history is its memory" ruling that scoped sudo escalations (issue #98).

## Crash safety and horcrux

Escrow state (budgets, holds, approvals, quotas) persists to the store on every spend and restores on construction. For airgap transport, `gatherState()` / `restoreState(data)` serialize the ledger into (and out of) a horcrux payload, so a restored brain keeps its accounting history.

A restore validates before it installs anything: an absent payload answers `{ restored: false, reason: 'no_data', persisted: false }`, an unusable one `{ restored: false, reason: 'invalid_payload', refused: [{ field, key?, reason, saw }], persisted: false }` with the live maps untouched, and a restore whose write is refused rolls the maps back and answers `{ restored: false, reason: 'persist_failed', persist, code }`. A landed restore reports `{ restored: true, fields, budgets, persisted }`, plus `memoryOnly: true` when only process memory took it.

A torn or unreadable escrow file freezes the ledger for EVERY instance in the process, not just the one that noticed: `getBudget` answers the frozen row `{ spent: 0, limit: 0, available: 0, unknown: true, corrupt: true, code: 'E_ESCROW_STORE_CORRUPT', reason: 'store_corrupt' | 'store_unreadable' }`, `canSpend` answers `{ allowed: false, reason: 'store_corrupt', available: 0, code: 'E_ESCROW_STORE_CORRUPT' }`, and a hold or spend refuses under the same code - a cached row is never served from a store that could not be read. Repairing the file heals the next read (and rehydrates from it) without a restart; the `escrow:storeTorn` / `escrow:storeRepaired` events name both directions.

## Events

| Event | When |
|-------|------|
| `escrow:loaded` | The store was read successfully on construction |
| `escrow:loadError` | The store could not be read (the error rides the event) |
| `escrow:saved` | State was written through the store |
| `escrow:saveError` | A state write failed or was refused |
| `escrow:storeTorn` | A torn/unreadable store froze the ledger; every instance in the process adopts the verdict |
| `escrow:storeRepaired` | A previously torn store became readable, the tear cleared and rows rehydrated |
| `escrow:budget:check` | `canSpend` evaluated |
| `escrow:budget:malformed` | A stored budget row could not be interpreted |
| `escrow:budget:refused` | A budget/limit write did not land |
| `escrow:spend:recorded` | Spend recorded |
| `escrow:spend:refused` | Spend refused (the `why` field names the reason) |
| `escrow:spend:unpersisted` | The spend applied in memory but its write did not land |
| `escrow:spendAlert` | The spend-alert threshold was crossed |
| `escrow:runaway` | The runaway detector sampled a spend |
| `escrow:runaway:blocked` | Runaway-spend detector blocked a recordSpend |
| `escrow:refund:refused` | Refund refused |
| `escrow:hold:refused` / `escrow:release:refused` / `escrow:check:refused` | A hold, release, or hold check was refused |
| `escrow:hold:inconsistent` | A hold's absolute and monotonic readings disagree past the clock budget (vant#639); the hold is answered from the monotonic reading |
| `escrow:holds_pruned` / `escrow:holds_prune_refused` | The store-load prune dropped expired holds, or refused because the clock is untrusted |
| `escrow:approval:refused` | An approval could not be recorded |
| `escrow:restore:refused` | A restore's write was refused and the live maps were rolled back |
| `escrow:execute:before` / `escrow:execute:check` / `escrow:execute:after` | The middleware gate lifecycle |
| `escrow:kernelWitnessRefused` | The kernel witness refused the operation |
| `escrow:usage:recorded` | One call's local estimate and provider usage were recorded |
| `escrow:usage:variance` | The variance crossed the threshold; the row carries `E_ESCROW_USAGE_VARIANCE` |
| `escrow:restored` | Persisted state loaded on construction |

## Function reference

Unless marked `Escrow#`, each row is a module export from `require('./lib/escrow')`. `Escrow#` rows are methods on an `Escrow` instance from `new Escrow()` or `escrow.create()`. The module does not export standalone `refund`, `getBudget`, `setBudgetLimit`, `setBudget`, `incrementQuota`, `getQuota`, `recordFailure`, or `recordSuccess` wrappers.

| Function or method | What |
|----------|------|
| `canSpend(agentId, amount, opts?)` | Budget check; `{ allowed, reason, available }`; `opts.workspace` scopes to an org pool |
| `recordSpend(agentId, amount, opts?)` | Debit; runaway detector first; workspace form debits member AND pool; `opts.retries` charges every retry |
| `recordUsage(agentId, spec)` | Record local estimate vs provider usage; over-threshold variance is audited and reaches posture metrics |
| `reconcile(opts?)` | Per-agent variance over `since` (1d/24h/30m/90s/ISO) from the audit ledger |
| `Escrow#refund(agentId, amount, opts?)` | Credit back; never above limit; workspace form restores both rows |
| `Escrow#getBudget(agentId, opts?)` | `{ spent, limit, available }`; auto-creates; workspace form resolves pool/member rows |
| `Escrow#setBudgetLimit(agentId, limit, opts?)` | Change the limit, keep spent metrics; workspace form sets member cap or pool size |
| `setWorkspaceBudget(ws, amount)` | Set a workspace org-pool budget |
| `getWorkspacePool(ws)` / `listWorkspacePools()` | Read one / all org pools |
| `setWorkspaceMemberLimit(ws, agentId, limit)` | Cap a member's draw from its pool |
| `workspaceCanSpend(ws, id, amount)` / `workspaceRecordSpend(ws, id, amount)` | Pool-scoped check / debit |
| `hold(holdId, condition)` | Reservation with timeout; NOT a debit |
| `release(holdId)` / `checkHold(holdId)` | Drop / inspect (expired holds self-clean) |
| `requestApproval(op, reason)` | `{ approvalId }` for sensitive ops |
| `approve(id, by)` / `checkApproval(id)` | Owner-side grant / verify |
| `checkQuota(agentId, op)` / `Escrow#incrementQuota(agentId, op)` | Rolling-window counters |
| `isOpen(service)` / `Escrow#recordFailure(service)` / `Escrow#recordSuccess(service)` | Circuit breaker per service |
| `beforeExecute(ctx)` / `afterExecute(ctx)` | The combined gate |
| `execute(ctx)` | Strict middleware variant; throws on denial |
| `getBrainEscrowStatus()` / `setBrainQuota(budget)` | Current-brain ledger |
| `getStackEscrowStatus()` | Per-brain report across the stack |
| `gatherState()` / `restoreState(data)` | Horcrux serialization (validates; answers `{ restored, reason, persisted }`) |

> **Export note:** `escrow.resetBudget` was advertised on the
> module exports but called a method that never existed - any call
> threw `TypeError`. Use `Escrow#setBudgetLimit(agentId, limit)` (keeps
> spent metrics) or `Escrow#setBudget(agentId, budget)` (resets spent to
> zero). Fixed in pass 77; the exported `escrow.resetBudget(agentId, budget)`
> wrapper now delegates to `setBudget` and returns the budget.

---

## Related

- [Escrow Concepts](/vant/security/escrow) - concepts, guarantees, and market integration
- [Sudo](/vant/reference/sudo) - the privilege layer used to gate spend
- [Settlement](/vant/operations/settlement) - federation pool settlement built on escrow
