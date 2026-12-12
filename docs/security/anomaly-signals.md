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
the SSE board uses - and raises typed signals. It is **on** when a caller
attaches it; it does not start itself.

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

The module does not attach itself. Three calls make it live, each owned by the
surface that should make it:

1. **Boot:** `require('./anomaly').start()` attaches the default detector to the
   process event bus.
2. **Audit:** pass `onSignal: (row) => audit.log(row.action, row.data)` to keep
   the signal in the immutable chain.
3. **A reader:** `recent({ limit, code, subject })` is the list a CLI command
   would print. No CLI command reads it yet.

## Honest limits

- The bus is the input. A write that emits nothing is invisible, and
  `storage:saved` is one event per store call, not per byte.
- The detector is in-process and in-memory. It survives no restart, and two
  processes keep two baselines.
- `ANOMALY_TRAVELER_OFF_ROUTE` has no emitter yet, so it never fires today.
- A signal is not proof. It says "this is unusual"; the audit chain is what
  says what happened.

## Related

- [Audit Trail](/vant/advanced/audit) - the immutable record of what happened
- [Events](/vant/security/events) - the bus this module reads
- [Egress](/vant/security/egress) - what leaves the machine
- [Known Gaps](/vant/security/known-gaps) - what Vant does not protect against
