---
version: 0.8.6
permalink: /adr/0001-fail-closed-capability-gate
layout: default
title: "ADR 0001: A capability gate that cannot answer refuses"
description: Standalone library sandboxes deny by default while Vant's operator CLI keeps the advisory, a present but unusable sandbox refuses typed, and a rate limiter that answers nothing is not a permission.
nav_order: 142
---

# ADR 0001: A capability gate that cannot answer refuses

## Status

Accepted. It holds in `lib/gate.js` and every service module that routes its capability check through it.

## Context

The gate had four clones, one per service module, and each clone compared `sandbox.can` method references to decide whether the sandbox was configured. That comparison is always equal, because `can()` is a prototype method shared by every instance. The result: an explicitly configured sandbox was read as the default stub, and the gate allowed everything.

Two more shapes read as consent. A sandbox module that failed to load fell into the same branch as a sandbox that is not in the process at all, so a syntax error or a partial build allowed every call. And the rate-limit seam asked `qos.check()`, a member `lib/qos.js` has never exported, so every rate limit answered `{ allowed: true }` and a broken limiter did the same.

## Decision

- A standalone library caller with no sandbox or the untouched default stub refuses by default with `GATE_SANDBOX_NOT_CONFIGURED`; explicit `VANT_GATE_STRICT=0` or `false` restores the legacy allow-with-one-advisory posture. Vant's own `bin/` operator entrypoints keep the one-advisory-per-message-per-minute posture while `VANT_GATE_STRICT` is unset so `node bin/vant.js` (or a linked `vant`) works without a sandbox; explicit `1` or `true` denies them too. Boot configures an explicit posture.
- A sandbox that is present but cannot be asked refuses with `GATE_SANDBOX_UNAVAILABLE`, and the refusal names the cause. Presence without a verdict is not absence.
- A rate limiter that answers nothing is not a permission: an injected limiter without `check()`, that throws, or that answers no verdict refuses, and the refusal sticks for the process. The built-in limiter is a per-key sliding window with no dependency on `qos`.
- The one warning is keyed by message, not by scope, so one invocation prints one sentence.

## Consequences

A partial build or a broken dependency stops traffic instead of running open. That is the point, and it is also the cost: a damaged install refuses reads as well as writes, so the operator must read the refusal text to find the cause. The advisory fires once per process per minute, so a long-lived process cannot hide a posture change behind its own latch.

## Alternatives rejected

- Fail closed on an absent sandbox for the operator CLI too when unset. It would brick `node bin/vant.js` without a boot; the default deny applies to library callers, while the operator entrypoints keep the advisory unless `VANT_GATE_STRICT=1` is set.
- Keep the silent allow. That was the defect: corruption read as permission.
- Delegate the rate limit to `qos.RateLimiter`. It is async and carries one global 60 per minute cap, so one caller's 20 per minute budget could starve another caller's 5 per minute budget.

## Evidence

- `lib/gate.js` line 200: `checkCapability` answers a verdict, and the refusal branches below it return `GATE_SANDBOX_UNAVAILABLE` when a supplied sandbox is missing or has no `can()`.
- `lib/gate.js` line 437: `getSandbox()` hands back `_unavailableSandbox()` (line 414) that carries `_sandboxUnavailable` (line 418), never `null`, for that case.
- `lib/security.js` line 49: the security layer routes its read and write probes (lines 49 and 56) through `gate.checkCapability` instead of probing the sandbox directly.
- `tests/security-hardening.test.js` line 234: the regression block that keeps the configured-sandbox hole closed (pins at lines 239, 248 and 258).
