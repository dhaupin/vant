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
| An unconfigured sandbox allows | `lib/gate.js` | Untouched standalone library use has no boot to configure capabilities, so the gate allows the operation with a one-time advisory per process. Boot now always configures an explicit posture (including `canNetwork` from the boot scopes), so stock installs enforce their named limits | Default deny for the untouched standalone stub (a breaking library change) |
| Encryption at rest is opt-in | `lib/brain.js` | A stock install stores the brain as plaintext because no key is required at boot. When encryption is explicitly on (`VANT_STORAGE_ENCRYPT=1` with `VANT_STORAGE_KEY`), the brain tree fails closed: a plaintext brain file read refuses with `STORAGE_BRAIN_PLAINTEXT_MIGRATION_REQUIRED` until `brain.migrateAtRest()` seals the tree, and `vant start` seeds sealed files | A required key at boot, with a migration path |
| Third-party code is trusted by version | `package-lock.json` | A dependency can be compromised after the pin. New dependencies now need a registry provenance presence check (attestation, signature and licence match) and a current named review, and the offline census fails once `reviewBy` passes; neither proves the publisher stayed honest | Full sigstore verification on install and provenance that the publisher itself signs beyond a declaration check |
| A model provenance is self-attested | `lib/model-provenance.js` | Vant does not call a language model, so a caller or env declaration is self-attested: `audit.log` validates the shape, pins the first version per provider and records a `model:drift` row when it changes, and `vant export bundle` carries it as `provenance.json`. A gateway that terminates the call can stamp `source: "gateway"` with an HMAC-SHA256 attestation under `VANT_MODEL_GATEWAY_KEY` (and matching `VANT_MODEL_GATEWAY_KID`), which Vant verifies before storing the pin, row or bundle entry; a stock install without a signing gateway remains self-attested | A provider-signed response, or a required signing gateway in front of every model call |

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
