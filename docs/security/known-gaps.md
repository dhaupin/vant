---
version: 0.8.6
permalink: /security/known-gaps
layout: default
title: Known Gaps
description: What Vant does not protect against, stated plainly - each gap names the surface, the honest limit, and what would close it.
nav_order: 76
---

# Known Gaps

> A security product that only lists its walls is telling half the story. This page lists the doors we know are open, why they stay open, and what would close them.

Every row below is true for version 0.8.6. A gap that gets fixed leaves this page and enters the changelog with the test that pins the fix. If you find a **bypass** of a wall described here, that is a finding and we want it: see [SECURITY.md](https://github.com/dhaupin/vant/blob/axolotl/.github/SECURITY.md).

## The list

| Gap | Surface | The honest limit | What closes it |
|-----|---------|------------------|----------------|
| Repository permissions are brain permissions | `models/` | The brain is plain markdown in your repository, by design, so anyone who can push to the repo can rewrite memory | A second write gate between git and the runtime; until then, branch protection is the control |
| An unconfigured sandbox allows | `lib/gate.js` | Standalone library use and a stock install with no configured posture allow the operation, with a one-time advisory per process | Boot always configures a posture, or the default becomes deny |
| The boot network floor is permissive | `lib/sync.js` | A stock boot grants read, write and execute and no network scope; that is read as Vant's own floor, not an operator deny, so sync stays allowed. A host that configured a sandbox without `canNetwork` is refused by name | A first-run posture that names `network` explicitly |
| Unpinned mesh peers are accepted in auto mode | `lib/crew-bus.js` | The default signature posture is `auto`: a pinned peer must sign with its ed25519 key and a revoked key is refused, but a peer with no pinned key can still speak with the shared HMAC secret. Set `VANT_CREW_SIGNATURES=required` to refuse every unpinned peer. `vant doctor --security` grades the posture (`crew-signatures`) and warns once a peer is registered | Pin keys for every peer, or make `required` the default |
| Webhook freshness trusts the wall clock | `lib/webhooks.js` | The sudo, QoS, relay-ride, network, memory, escrow, persistent-grant and habitat freshness decisions use `lib/clock-guard.js`; the webhook replay window and seal-age check still compare against `Date.now()` directly, so a clock jump can widen or narrow replay freshness | Move the webhook freshness checks to the clock guard |
| Encryption at rest is opt-in | `lib/brain.js` | Brain writes can be encrypted, but nothing forces it: a brain without the key is plaintext on disk | A required key at boot, with a migration path |
| Budget knobs can still swallow a zero | `lib/`, `bin/` | `scripts/scan-zero-defaults.js` records 26 deferred `||` fallbacks on budget, cap, limit, TTL and quota names where a deliberate `0` reads as the default. The scan prints each line and pins the count, so the list is visible and cannot grow silently | `??` or an explicit presence check on each row |
| One config knob gates nothing | `lib/config.js` | `scripts/scan-config-readers.js` reports one gap: `VANT_TEST` / `test.mode` has no consumer. `config.isTest()` reads `VANT_TEST`, but no module in `lib/` or `bin/` calls it, so the setting gates nothing today. The scanner reports it as a gap on every run and never allow-lists it as healthy | Call `isTest()` where test mode should change behavior, or delete the knob |
| The build chain is reported, not blocked | `package-lock.json` | The dev-only dependency tree carries two advisories: a critical `cross-spawn` command-injection range and a moderate `semver` ReDoS range. `npm run audit:dev` prints both; `npm run audit:dev:strict` exits 1; CI does not block on them | Bump the transitive dependencies, then run the strict census in CI |
| Third-party code is trusted by version | `package-lock.json` | A dependency can be compromised after the pin; the tree can check what it resolved, not whether the publisher was honest | Provenance checks and a review clock per new dependency |
| Door auth lockout is not wired | `lib/auth.js`, `lib/mcp.js`, `lib/server.js` | `Auth` has a five-failure, 60-second lockout helper with durable state, but no HTTP door calls `recordFailedAttempt`. Repeated bad keys are bounded only by the per-client rate limiter (MCP default 240 requests per 30 seconds) | Call `recordFailedAttempt` on failed door auth, return the lockout verdict with `Retry-After`, and pin the door behavior |
| A model provenance is self-attested | `lib/model-provenance.js` | Vant does not call a language model, so the agent that reasons declares `{provider, model, modelVersion}` on the row it writes. `audit.log` validates the shape, pins the first version per provider and records a `model:drift` row when it changes. `vant model pin`/`list`/`verify` expose the same store to an operator, and `vant export bundle` carries it as `provenance.json` (the pins, the drift rows and the declared model). The ledger proves the claim was made, by whom and when; it cannot prove the provider served that version | A provider-signed response, or a gateway that stamps the resolved version into the row |

## Why these are published

A limit that nobody writes down becomes a surprise later. Three rules keep this page honest:

1. **A row names a surface and a mechanism**, not a feeling. If a row cannot name the file where the limit lives, it does not belong here.
2. **A row names what would close it.** "Harden the sandbox" is not a plan; "per-node keys with rotation" is.
3. **A fixed row leaves.** The changelog entry names the test that fails without the fix, and this page drops the row in the same change. A page that only grows is a page nobody trusts.

## What this page is not

- It is not a threat model. It lists known limits; it does not enumerate every attacker.
- It is not the scope list. Out-of-scope reports (social engineering, volumetric denial of service, host access) are listed in the security policy.
- It is not a promise of a date. A gap here may stay open for a long time, and saying so is the point.

## Related

- [Security policy](https://github.com/dhaupin/vant/blob/axolotl/.github/SECURITY.md) - scope, response targets, reported postures
- [Advisories](/vant/security/advisories) - how a report becomes an advisory
- [Security overview](/vant/security/) - the gate chain and where each layer is enforced
- [Environment & Limits](/vant/security/environment) - the env vars that raise or lower each ceiling
- [Best Practices](/vant/security/best-practices) - the hardening checklist for a deployment
