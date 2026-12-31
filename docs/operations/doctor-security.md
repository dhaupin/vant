---
version: 0.8.6
permalink: /operations/doctor-security
layout: default
title: Doctor Security
description: An operator self-check of the hardening posture - seventeen checks that read real state, each with a remedy, and an honest unknown when a check cannot measure.
nav_order: 78
---

# Doctor security

`vant health` answers "does this runtime work". This page asks: "is it safe to leave running as configured". A green health line has never implied a hardened install; the two checks read different things.

The code is `lib/doctor-security.js`; the door is `bin/doctor.js`, routed as `vant doctor`.

```bash
vant doctor --security            # human report, one block per check
vant doctor --security --json     # machine report
node scripts/doctor-security.js   # from a checkout: the same report without the CLI wrapper
```

Exit codes:

| Code | Status | Meaning |
|------|--------|---------|
| 0 | ok, warn | Working install. A warn is a finding, not a breakage. |
| 1 | fail | The install cannot do what it claims. |
| 2 | unknown | A check could not read its input. This is not a pass. |
| 3 | usage | Unknown argument or malformed invocation. |

`fail` and `unknown` are different on purpose. `vant health` folds `unknown` into 1 because a person or `vant start` reads it; a posture-gate script needs to tell "bad" from "blind". `lib/health-verdict.js` owns the ranking fail > unknown > warn > ok, and this module calls that classifier instead of copying it.

The CLI also exits `1` when the brain layout is read-only or Node is below the support floor, even if every security row is `ok` or `warn`. The layout and Node lines above the checks name that condition. It also scans for orphan holds, travelers, and locks through `lib/orphan-reaper.js`. Orphan findings print beside the checks and appear in `--json` as `orphans` and `orphanProblems`. They are not one of the seventeen graded rows.

## Version pins it prints

Three facts print above the checks: the brain layout the tree was written for, the Node support verdict, and the mycelium pin. Each can drift silently and none is a hardening verdict on its own.

```text
mycelium: pinned 2584986  bytes: MYCS3 (reads MYCS1/MYCS2/MYCS3) / MYCD3 (reads MYCD1/MYCD2)  wire: contract 2
sidecar: not contacted (doctor opens no sockets) - a vector search reads its live contract
```

The commit comes from `lib/vendor/mycelium/VENDOR.json`. The wire contract is `MyceliumConnector.SUPPORTED_CONTRACT`, the same number `connect()` enforces. The `--json` report carries the same facts under `mycelium` (`commit`, `snapshot`, `delta`, `contract`, `vendoredAt`).

Doctor does not call the sidecar: this door opens no sockets by design. A vector search reads a live sidecar version, not doctor. A vendor manifest that cannot be read prints `mycelium: pin unreadable - <reason>` rather than an empty pass.

**A key is not a closed door.** `auth-door` answers `ok` only when a key resolves *and* a door requires it: `lib/server.js` authenticates only when `VANT_SERVER_AUTH_REQUIRED=1` (or `server.authRequired`) is set, and the MCP door only when `VANT_MCP_REQUIRE_KEY=1` (or `mcp.requireKey`) is. A resolvable key with neither flag answers `warn` and names the flags to set, because that install accepts unauthenticated requests on `POST /call` (measured on the 0.8.6 image). The REST door reads the key from `x-api-key`.

## The checks

| Check | Severity | What it reads | A fail means |
|-------|----------|---------------|--------------|
| `rest-bind-exposure` | critical | `config.serverBind()`, `config.serverCert()` | The REST door is reachable from another host with no TLS |
| `rest-plaintext` | high | bind, cert, `VANT_SERVER_INSECURE` | Plaintext HTTP on a non-loopback bind |
| `auth-door` | high | `config.authPosture()` (key presence AND the enforcement flags `server.authRequired` / `mcp.requireKey`) | No auth key and a wide bind: the door answers anyone |
| `secret-file-permissions` | high | mode of `.env` and `config.ini`, whether each holds a secret-shaped line | A secret file is readable by group or other |
| `operator-grant` | high | `config.loadBrainConfig().orgchart.operatorScopes` | Not a fail: a missing `write` scope warns that a fresh write process can bounce |
| `audit-chain` | critical | `audit.verify()` | The ledger does not match its own digests, or was torn and salvaged |
| `audit-anchor` | medium | `audit.readHead()`, anchor MAC key source (`VANT_AUDIT_HEAD_SECRET` or legacy `VANT_TOKEN_SECRET`) | The head anchor MAC does not verify, or `VANT_AUDIT_HEAD_SECRET` is invalid (malformed or shorter than 16 characters) |
| `sandbox-posture` | medium | `sandbox.capabilityPosture()` | Not a fail: allow-by-default is a warning, because it is the documented default |
| `uncapped-surfaces` | low | `limits.UNCAPPED` | Not a fail: names the payload surfaces that carry no cap |
| `brain-at-rest` | high | `VANT_STORAGE_ENCRYPT`, `VANT_STORAGE_KEY`, prefixes of brain, state, audit and snapshot files | Encryption is requested without a key, encryption is on while a file is still plaintext, or `VANT_STORAGE_ENCRYPT` has an invalid value |
| `crew-signatures` | high | `crewBus.status().signatures` (or `VANT_CREW_SIGNATURES`) and the registered peers | Not reachable: explicit `auto` is a warning even with no peers (a peer with no pinned key can speak with the shared HMAC secret), `legacy` is a warning because no ed25519 signature is checked, and an unrecognised value is `unknown`. `required` is the pass and the default posture |
| `brain-history` | high | `VANT_BRAIN_HISTORY_REQUIRED`, `VANT_BRAIN_TRUSTED_SIGNERS`, `VANT_BRAIN_HISTORY_BASE` and git signatures over commits touching `models/` | A commit touching `models/` is unsigned or signed by an untrusted signer, or the gate environment/signers file is invalid. Unconfigured signatures are a warning; see `docs/security/brain-history.md` |
| `audit-head-strict` | medium | `VANT_AUDIT_HEAD_REQUIRE_DEDICATED` | Enabled is `ok`; unset or `0` warns because the audit head falls back to `VANT_TOKEN_SECRET`; a malformed value fails closed (`ENCRYPT_KEY_INVALID`). Fresh `vant init` writes `1` when the dedicated key is distinct |
| `gate-strict` | medium | `VANT_GATE_STRICT` | Unset (default strict) or enabled (`1`/`true`) is `ok`: untouched or missing standalone library sandboxes are denied (Vant's own `bin/` operator entrypoints keep the advisory unless set to `1`/`true`); explicit `0`/`false` warns because the legacy allow-with-one-time-advisory posture is active; a malformed value fails closed (`GATE_STRICT_INVALID`). Boot still configures an explicit posture either way |
| `memory-strict` | medium | `VANT_MEMORY_REQUIRE_EXPECT_REV` | Enabled is `ok`; unset or `0` warns because unchecked memory writes keep last-wins behavior; a malformed value fails closed (`MEMORY_INPUT_INVALID`) |
| `model-gateway` | high | `VANT_MODEL_GATEWAY_REQUIRED` | Unset (default strict) or enabled (`1`/`true`) is `ok`: response-bound gateway or provider attestations are required; explicit `0`/`false` warns because caller/declared provenance remains self-attested and legacy untied gateway attestations verify; a malformed value fails closed (`E_MODEL_PROVENANCE_INVALID`) |
| `known-gaps-page` | low | row count of `docs/security/known-gaps.md` | Not reachable: a missing or unreadable page is `unknown`, and a present page with zero rows is `warn` |

Twelve rows can reach `fail`: `rest-bind-exposure`, `rest-plaintext`, `auth-door`, `secret-file-permissions`, `audit-chain`, `audit-anchor`, `brain-at-rest`, `brain-history`, `audit-head-strict`, `gate-strict`, `memory-strict` and `model-gateway`. The rest are findings on a working install, which is why they answer `warn`: turning them into failures would fail every first boot, the same call `lib/health-verdict.js` documents for `vant health`.

## What unknown means here

Every fact is collected in its own `try`. A module that throws, a config that answers nothing, or a ledger that cannot be read makes the check that needed it answer `unknown` with a remedy. The overall status then rises to `unknown`. No path renders a missing input as `ok`. The script never prints a pass line while an `unknown` is present; it prints `COULD NOT MEASURE` and names the rows.

## What it does not check

- **Anything that needs a network call.** No provider probe, no certificate expiry, no DNS. A doctor that reaches out is a doctor an attacker can point somewhere else.
- **The brain's content.** Injection-shaped text in memory belongs to `security.checkBrainHealth()` and the crashtest packs, not this check.
- **A docker posture.** `docs/operations/docker-hardening.md` covers the container flags. This module reads the install from inside the process, so it cannot see a read-only root or a dropped capability.
- **Remediation.** Every row carries a remedy, and nothing here runs it. A self-check that changes the tree cannot be trusted to grade it.
- **Per-tenant or per-agent posture.** This grades one install.

## Wiring

The module is self-contained and read-only. `vant doctor` in `bin/vant.js`'s command table routes to `bin/doctor.js`; the script in `scripts/` is a wrapper for a checkout that has no CLI on the PATH.
