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
| An unconfigured sandbox allows | `lib/gate.js` | Untouched standalone library use has no boot to configure capabilities, so the gate allows the operation with a one-time advisory per process; the missing-sandbox branch emits the same advisory. Boot always configures an explicit posture (including `canNetwork` from the boot scopes), so stock installs enforce their named limits, and opt-in `VANT_GATE_STRICT=1` denies untouched or absent standalone sandboxes with typed refusals | Default deny for the untouched standalone stub (a breaking library change) |
| Encryption at rest is opt-in | `lib/brain.js` | Fresh installs created by `vant init` encrypt at rest by default: `.env` gets a distinct `VANT_STORAGE_KEY` and `VANT_STORAGE_ENCRYPT=required`, and CLI entry points load it; a stock install with no `.env` (or an existing plaintext tree whose `vant init` rerun leaves the posture unset) stores the brain as plaintext because no key is required at boot. When encryption is explicitly on (`VANT_STORAGE_ENCRYPT=1` with `VANT_STORAGE_KEY`), the brain tree, `models/audit-rotate/audit-<digits>.json` archives, the `models/state.json` active-brain pointer and the `models/audit-rotate/.audit-pruned.json` prune receipt refuse plaintext with `STORAGE_BRAIN_PLAINTEXT_MIGRATION_REQUIRED`; `brain.migrateAtRest()` seals the active private brain tree, archives, pointer, receipt and `.snapshots` trees, and scrubs legacy plaintext WAL records/blobs (reporting unparseable leftovers as errors); `vant start` seeds sealed files, boot loads a sealed pointer without the circular-load crash, `_loadState()` propagates the refusal, prune refuses plaintext or unreadable receipts, brain config refuses a plaintext load/save, config getters propagate the refusal instead of reading as absent or OPEN, and `vant doctor --security` samples the pointer, receipt, archives and snapshots. Opt-in `VANT_STORAGE_ENCRYPT=required` also refuses `boot.init()`, `vant.init()` and `vant start` with `STORAGE_ENCRYPT_KEY_REQUIRED` before any state write when the key is missing or empty, and malformed posture values fail closed with `CONFIG_INVALID`; `vant init --encrypt-existing` is the guided migration path for an existing plaintext tree (mints missing keys, writes `VANT_STORAGE_ENCRYPT=required` when no posture line exists, refuses an explicit disabling posture, and seals through `brain.migrateAtRest()`), but a stock install with encryption unset (no `.env`) or a legacy tree whose operator has not run the flag remains plaintext | Required encryption by default at boot, with a migration path |
| Third-party code is trusted by version | `package-lock.json` | A dependency can be compromised after the pin. New dependencies need a registry provenance check plus a current named review, and the offline census fails once `reviewBy` passes. The provenance check now binds the SLSA statement subject name, version and tarball sha512 digest to `dist.integrity`, verifies the DSSE signature against the bundle certificate, and checks the issuer name and transparency-log time window. Setting `VANT_DEPSTRUCT_TRUST_ROOT` also verifies the bundle certificate chain to an exact pinned Fulcio root and pins transparency-log `logId` metadata; for each pinned tlog entry it verifies the Rekor inclusion proof over `canonicalizedBody` and the signed checkpoint against the pinned tlog public key; without it, a self-signed certificate with the expected issuer name can still pass. Staged key rotation uses an explicit current plus previous trust-root pin (`VANT_DEPSTRUCT_TRUST_ROOT_PREVIOUS`) with optional `validFor` windows, and pinned npm registry integrity keys (`VANT_DEPSTRUCT_REGISTRY_KEYS` or trusted-root `registryKeys`) verify `dist.signatures` over `${name}@${version}:${integrity}` with ECDSA P-256 SHA-256 and multiple keyids. Staged TUF verification (`VANT_DEPSTRUCT_TUF_ROOT`, optional `VANT_DEPSTRUCT_TUF_ROOT_PREVIOUS`) checks Ed25519 threshold signatures over canonical `signed` metadata, expiry, strictly increasing versions, and old plus new root thresholds during an explicit two-file rollover; pinned local update metadata (`VANT_DEPSTRUCT_TUF_TIMESTAMP`, `VANT_DEPSTRUCT_TUF_SNAPSHOT`, `VANT_DEPSTRUCT_TUF_TARGETS`) checks the timestamp, snapshot and targets role thresholds and expiry plus exact version, hash and length chain bindings, and `VANT_DEPSTRUCT_TUF_STATE` persists the root/timestamp/snapshot/targets version floor across runs so a rollback refuses; remote TUF network fetching and publisher-signed provenance beyond a declaration remain absent | Pinned Sigstore trust roots with remote TUF updates, persisted rollback protection and publisher-signed provenance |
| A model provenance is self-attested | `lib/model-provenance.js` | Vant does not call a language model, so a caller or env declaration is self-attested: `audit.log` validates the shape, pins the first version per provider and records a `model:drift` row when it changes, and `vant export bundle` carries it as `provenance.json`. A gateway that terminates the call can stamp `source: "gateway"` with an HMAC-SHA256 attestation under `VANT_MODEL_GATEWAY_KEY` and matching `VANT_MODEL_GATEWAY_KID`, a rotation key ring under `VANT_MODEL_GATEWAY_KEYS` keyed by kid, or an Ed25519 attestation verified against pinned public keys in `VANT_MODEL_GATEWAY_PUBLIC_KEYS`; Vant verifies the claim before storing the pin, row or bundle entry. A gateway can also include optional `responseSha256` from `model-provenance.responseDigest()` in the signed bytes, binding the exact response bytes without changing the old attestation bytes or model pin identity. A provider that signs its own response can stamp `source: "provider"` with mandatory `responseSha256` and an Ed25519 attestation verified against pinned public keys in `VANT_MODEL_PROVIDER_PUBLIC_KEYS` (with optional `VANT_MODEL_PROVIDER_KID` pinning), and opt-in `VANT_MODEL_GATEWAY_REQUIRED=1` refuses caller/declared self-attestation and requires either a verified response-bound gateway attestation or a verified provider-signed response. `signProviderResponse()`, `signGatewayResponse()` and `vant model sign` let a stock provider or gateway emit a response-bound attestation over the canonical bytes, but a stock install with the flag unset remains self-attested and a provider still must call the helper (or sit behind a signing gateway), so an install without pinned provider keys relies on a gateway or a declaration | A required signing gateway in front of every model call, or providers that emit signed responses under pinned keys |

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
