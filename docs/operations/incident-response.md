---
version: 0.8.6
permalink: /operations/incident-response
layout: default
title: Incident Response
nav_order: 86
description: The general incident runbook - name the severity, copy the evidence before you repair anything, and end with a dated nonconformity record instead of a paragraph.
---

# Incident Response

> An incident is a security event with a clock. Something happened, you do not yet know what, and the first hour decides what you will still be able to prove afterwards. Every step here reads before it writes. The one step that changes the record of what happened is the last one, and it is a decision, not a cleanup.

This page is the general runbook. It is not the steward cookbook in [Steward Runbook](/vant/operations/steward-runbook), and it is not one of the three disaster runbooks: [Corrupted Brain](/vant/operations/runbook-brain-corruption), [Lost Key](/vant/operations/runbook-key-loss) or [Mesh Split](/vant/operations/runbook-mesh-split). It holds the parts those pages leave out: the severity ladder, who decides, the order of the phases, how to keep the evidence, and how the review becomes a record.

## When this applies

Run this when any of these is true:

- `vant health --json` reports a check that is `fail` or `warn` and was clean before (it exits `1` when a check fails or is `unknown`, `0` when none does).
- `vant validate --check` reports an audit chain problem; the `audit.verify()` result behind it carries `chain.brokenTotal > 0`, `truncated: true`, `anchorMissing: true` or `anchorForged: true`.
- A private report arrives, or a credential is found outside its env var.
- A guest, a peer, or an agent did something its role does not allow.
- Two operators disagree about whether the runtime is behaving as designed.

A slow request is not an incident. A single refusal is not an incident either: a refusal is the security chain working. The ladder below decides.

## The severity ladder

The four names and the fix targets are exactly the ones [SECURITY.md](https://github.com/dhaupin/vant/blob/axolotl/.github/SECURITY.md) publishes, so an incident and an inbound report grade the same way. One ladder, two readers.

| Level | What it means | A concrete example on this runtime | Fix target |
|-------|---------------|------------------------------------|------------|
| Critical | remote code execution, auth bypass, or secret disclosure | a guest called an authority verb and the door allowed it; a token appeared in a log line | 30 days |
| High | privilege escalation, sandbox escape, SSRF to an internal target | a write the sandbox denied still landed under `models/`; the relay reached loopback | 60 days |
| Medium | low-cost denial of service, disclosure of non-secret state | the write budget was bypassed; a brain note was readable to the wrong habitat | 90 days |
| Low | hardening, defense in depth, a documented posture that is bypassable | a config value can widen the guest allowlist wider than its page says | next minor |

If two rows fit, choose the higher one and write down why. The review may lower it later. It cannot give back the hour spent on the smaller answer.

## Who decides

The operator is the root of trust, so the operator decides the level, the containment and the disclosure. Two more roles make the record worth reading:

| Role | Does | Does not |
|------|------|----------|
| Operator | names the level, runs the steps, makes the disclosure call | repair before the evidence is copied |
| Scribe | writes every command, answer and surprise with a timestamp | decide the level |
| Reviewer | reads the record afterwards | run the response |

On a single-maintainer install one person holds the first two roles for the first hour, and the record says so. The reviewer is a second maintainer or a peer operator who was not part of the response.

## The five phases

### 1. Detect

Write down what you saw, and when. Do not act yet.

```bash
vant health --json
vant validate --check
vant lock status
```

These three are read-only. `vant validate --check` runs the schema, the audit chain and the circuit breakers; its exit status follows schema validity, so read its `[Audit]` and `[Circuit Breaker]` sections as well as its code. `vant lock status` tells you whether a writer still holds the brain lease, which decides whether containment means "stop" or "wait".

### 2. Contain

Stop the bleeding without destroying the trail. Freeze the writers first, then copy the evidence, and only then change anything:

```bash
mkdir -p /tmp/incident-$(date +%F)
vant storage snapshot incident-$(date +%F)
cp -a models/private/<brain>/.audit.json \
  models/private/<brain>/.audit-head.json \
  models/private/<brain>/.audit-tamper.json /tmp/incident-$(date +%F)/
cp -a models/private /tmp/incident-$(date +%F)/models-private
```

If a secret escaped, rotate it in this phase - before any scrub, before any repair. A credential that reached a pushed commit is disclosed even if you force-push it away in the same minute. The order is rotate, scrub, announce, and [SECURITY.md](https://github.com/dhaupin/vant/blob/axolotl/.github/SECURITY.md) carries the full leak sequence.

Copy only the dotfiles that exist; note any that were missing. To stop a door rather than the whole install, narrow it instead of killing the process: run `vant config set mcp.requireKey true` and restart to close an open MCP door, revoke the guest with `vant guest revoke <id>`, or stop the relay with `vant config set relay.enabled false` and a restart of the serving boot. Every one of those is a change, so the copy above comes first.

### 3. Eradicate

Remove the cause, not the symptom:

- A guest that exceeded its role: revoke it, and say which tool it reached.
- A leaked token: rotate it, then find the log or the file that held it.
- A code defect: fix it and add the pin that fails without the fix. A security change whose test passes on the old tree is not finished.
- A wrong docs claim: fix the page and the code that disagreed, and pin the pair.

Nothing in this phase touches `.audit.json` or `.audit-head.json` by hand. The chain is the evidence: an editor makes it unverifiable, not fixed.

### 4. Recover

Bring the system back under the posture you intend to keep, then prove it:

```bash
vant validate --check
vant health
node scripts/brain-checksums.js verify models/private/<brain>
```

All three must answer clean before the incident is closed. `vant health` alone is not enough: it reads state, not the content of every file. Then make one small, real write through the agent (`vant memory learn post-incident-check "write path verified"`) and watch the lease release (`vant lock status`), because a read path that works says nothing about a write path that refuses.

### 5. Review

Within five business days, the scribe and the reviewer produce the record below. The review is not a summary of the fix. It is the answer to: what would have caught this sooner, and what in the tree now makes the same event impossible or visible?

## The review record

The review is one dated row per field, and the row about the nonconformity is the one that keeps the process honest.

| Field | What it must say |
|-------|------------------|
| Id | `INC-<YYYY-MM-DD>-<n>`, unique in the tree |
| Level | one of the four above, and the impact that set it |
| Timeline | first signal, containment, eradication, recovery, each with a time |
| What proved it | the command and the shape of its answer (`chain.brokenTotal: 1`, not "the audit looked wrong") |
| Blast radius | which brains, doors, peers or credentials were reachable, and which were not |
| Containment | what was frozen, what was copied, where the copy lives |
| Eradication | the fix commit and the pin that fails without it |
| Recovery | the three clean answers from phase 4, with their exit codes |
| Nonconformity | the dated record whose verdict is the typed refusal code, linked from [Security Advisories](/vant/security/advisories), tracked in vant#569 |
| Follow-up | the gap this event exposed, and the issue that owns it |

The nonconformity row is the ISO 9001 8.7 / 10.2 evidence the carrier system already models: a refused or failed stage carries a record whose verdict is the typed code, and the same deviation reproduces the same code. A review that names the gap but files no record leaves the next operator with a story.

## Tabletop cadence

One paper exercise per quarter, on a scratch tree, never on a live install. The record is a page, not a memory: scenario, questions, expected answers, what surprised the operator, and the follow-ups it produced. The first one is archived at [Tabletop, December 2026](https://github.com/dhaupin/vant/blob/axolotl/labs/archives/docs/tabletop-2026-12.md).

Nothing in this repository schedules the exercise. That is a named gap, not a silent one: the cadence is a quarterly habit until a scheduler owns it.

## Do not

- Do not repair before you copy. A snapshot or a byte copy is one command; a repaired ledger that cannot be verified is permanent.
- Do not append to `.audit.json` to "heal" a cut before the copy exists. The trail heals forward and the anchor moves, and the cut becomes unfalsifiable.
- Do not call `audit.acknowledgeTamper()` to clear the alarm before the ledger is safe. That alarm is the evidence that a cut happened.
- Do not run `brain-checksums.js write` to make a red divergence green.
- Do not scrub a leaked secret before you rotate it. Rotation first, always.
- Do not restore a backup that has not answered `restorable` from `scripts/verify-backup.js`.
- Do not lower the severity to fit a target. Write the level the impact sets, and record the target you missed.
- Do not publish exploit detail before the fix ships, unless a third party is already exploiting it.

## Related

- [Security Policy](https://github.com/dhaupin/vant/blob/axolotl/.github/SECURITY.md) - the ladder, the targets, the enforcement points
- [Security Advisories](/vant/security/advisories) - how a report becomes an advisory and where the record lives
- [Red-Team Charter](/vant/security/red-team-charter) - who may test which install, and the disclosure window
- [Audit and Compliance](/vant/advanced/audit) - the chain, the anchor, and the tamper journal
- [Runbook: Corrupted Brain](/vant/operations/runbook-brain-corruption) - when the damage is a file
- [Runbook: Lost Key](/vant/operations/runbook-key-loss) - when the damage is a key
- [Runbook: Mesh Split](/vant/operations/runbook-mesh-split) - when two installs disagree
- [Health](/vant/operations/health) - every check the detect phase reads