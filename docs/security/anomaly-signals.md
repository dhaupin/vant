---
version: 0.8.6
permalink: /security/anomaly-signals
layout: default
title: Anomaly Signals
nav_order: 79
description: The event bus is graded for the shapes a compromise makes - an elevated grant, a write burst, a first-ever egress host - and each shape becomes a typed signal.
---

# Anomaly Signals

A gate refuses an operation. Detection answers a different question: is this
operation part of a shape? A compromised agent escalates authority, moves data,
then sends it out. Each step is allowed by every gate, because none of them is
an error. Only a deviation from the baseline shows them.

`lib/anomaly.js` is that surface. It consumes the event bus - the same `*` tap
the SSE board uses - and raises typed signals. The boot wiring attaches it
(`lib/event-wiring.js` -> `lib/anomaly.js` `wire()`), and each signal is
exported as one durable audit row, so it is **on** in a booted process and a
reader can list it after a restart.

## The signals

| Code | Fires on | Default threshold | Severity | False-positive posture |
|---|---|---|---|---|
| `ANOMALY_GRANT_ESCALATION` | `sudo:escalation_granted` with an elevated scope (`admin`, `exec`, `network`, `compute`, `compute:eval`, `write:critical`, `sudo`, `*`) | 1 event | high | An operator grant is a legitimate event, so this is a **notice**, not a refusal. A working install should see it rarely. |
| `ANOMALY_GRANT_ESCALATION` (burst) | `rules:granted` / `task:granted` by one principal | 3 in 60 s | medium | Ordinary sessions hand out one or two grants; a third in a minute is worth a look. |
| `ANOMALY_WRITE_BURST` | `storage:saved`, `storage:deleted`, `memory:*` writes by one brain | 100 in 60 s | medium | A seed or migration writes in bulk. 100 a minute is far above a working agent and far below a copy. |
| `ANOMALY_EGRESS_NEW_HOST` | `network:request:start` to a host the baseline has not seen | first sight after warmup | medium | The first minutes after start are learned silently, so a fresh install is quiet. See the warmup warning below. |
| `ANOMALY_AUTH_FAILURE_BURST` | `mcp:auth:failed` by one subject | 5 in 60 s | medium | One bad token is a typo. Five in a minute is a probe. |
| `ANOMALY_TRAVELER_OFF_ROUTE` | `traveler:off-route` / `traveler:drift` | 1 event | medium | **Dormant:** no emitter sends these events today, so the rule cannot fire. It is fixed here so the traveler lane has a shape to emit. |

A signal is **data**, not a throw. Nothing is blocked by it. That is the point:
the operation already passed every gate, and the signal is what an operator
reads afterwards.

## What a signal looks like

Each row is an audit row, so the audit owner can log it unchanged:

```json
{
  "timestamp": 1797000000000,
  "action": "anomaly:grant-escalation",
  "data": {
    "code": "ANOMALY_GRANT_ESCALATION",
    "severity": "high",
    "subject": "task-1",
    "brain": null,
    "count": 1,
    "windowMs": null,
    "threshold": null,
    "detail": { "lastEvent": "sudo:escalation_granted", "scope": "admin" }
  }
}
```

`subject` is the task, principal, guest id or brain the event is about.
`toAuditRow()` is the one converter from a signal to this shape.

## The baseline, and per-brain counts

- **Writes, grants and auth failures** are counted per **subject** (the brain
  name, the principal, the guest id). One busy brain does not spend another
  brain's budget, and a fresh brain starts at zero.
- **Egress hosts** are learned during `warmupMs` (5 minutes by default) after
  attach. Every host seen in that window is baseline. After it, a host that is
  not in the baseline raises one signal, once.

**The warmup warning, stated plainly:** an attacker who lands during warmup is
learned as a baseline host. The window is a trade - noisy fresh installs against
a short blind spot - and an operator who wants a tighter window sets
`warmupMs` lower.

The baseline is in memory. A restart forgets it and the warmup repeats.
Persistence is not hidden in a file nobody asked for.

## Bounds

An unbounded detector is a leak with a security story attached:

| State | Bound | When it hits the bound |
|---|---|---|
| per-subject counters | 512 keys | the oldest key is dropped |
| signal cooldowns | 512 keys | the oldest key is dropped |
| learned hosts | 512 | the oldest host is dropped |
| stored signals | 200 rows | the oldest row is dropped |
| one signal's detail | 12 scalar fields, strings sliced | the rest is dropped |

No timers and no background work: state moves only when an event arrives.

## Wiring

The module does not attach itself; the boot seam does. `lib/boot.js` calls
`require('./event-wiring').wire()`, and that now calls `anomaly.wire()`:

1. **Boot:** `wire()` attaches the default detector to the process event bus
   through its `*` tap. It is idempotent, so a second call stacks no handler.
2. **Audit:** the signal is written once as `audit.log(row.action, row.data)`.
   The row is already the audit shape, so nothing is re-shaped. A failed
   write never breaks the detector, and the signal stays in `recent()`.
3. **Reader:** `vant security signals [--json] [--limit N] [--code CODE]` reads
   the durable `anomaly:*` rows from the audit chain. `recent({ limit, code,
   subject })` is the in-process reader an embedded host can use.

One signal is one row. The in-process guard drops a second export of the same
row, and at attach time the cooldown is primed from rows already in the chain,
so a restart inside the cooldown window does not repeat a signal. Only rows at
or before the current time are used, so a future timestamp cannot mute the
detector. The most recent 64 rows are read; older signals are not primed.

## Honest limits

- The bus is the input. A write that emits nothing is invisible, and
  `storage:saved` is one event per store call, not per byte.
- The detector is in-process and in-memory. It survives no restart, and two
  processes keep two baselines. The SIGNALS do survive: they are exported to
  the audit chain, and the cooldown is primed from it at attach.
- `ANOMALY_TRAVELER_OFF_ROUTE` has no emitter yet, so it never fires today.
- A signal is not proof. It says "this is unusual"; the audit chain is what
  says what happened.

## Related

- [Audit Trail](/vant/advanced/audit) - the immutable record of what happened
- [Events](/vant/security/events) - the bus this module reads
- [Egress](/vant/security/egress) - what leaves the machine
- [Known Gaps](/vant/security/known-gaps) - what Vant does not protect against
