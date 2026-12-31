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
| Repository permissions are brain permissions | `models/` | Plain markdown memory means anyone who can push to the repo can rewrite it; the optional signed-history gate runs inside the repo and cannot replace host permissions. | Branch protection and signed commits enforced on the git host; the host owns push permissions, so this is a design limit. |
| Encryption at rest is not required for legacy and no-`.env` installs | `lib/brain.js` | Fresh `vant init` installs encrypt with a distinct key, but a legacy or no-`.env` tree has no operator-held key and Vant will not invent or hide one at boot. | The operator runs `vant init --encrypt-existing` and guards the key; key custody is an operator design limit. |
| Third-party code is trusted by version | `package-lock.json` | Provenance, publisher identity pins and TUF metadata/target verification bind who published a version and which bytes were published, but cannot prove a signed release is not malicious. | A curated allowlist or independent review of each new version; verification cannot prove publisher intent, so this is a design limit. |
| The shipped boot stone carries dev credentials | `models/public/vant/boot/*.svg` | The stones are public by design (password in the filename, printed in the shipped README), and the payload still holds a 64-hex `relay.gateKey` and five agent private keys from the dev tree; a deliberate `vant horcrux restore` of the stone lands them on the operator's disk. | Re-mint the stones from a brain with no `relay.gateKey`, no `state/agent-keys.json` and no universe seeds; `npm run lint:shipped-secrets` records today's findings in `labs/shipped-secrets-baseline.json` and fails on a new one. |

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
