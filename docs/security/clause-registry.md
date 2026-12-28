---
version: 0.8.6
permalink: /security/clause-registry
layout: default
title: Clause Registry
nav_order: 135
description: A machine-readable map from each ISO 27001 clause this tree can satisfy to the artefact that does the work and the artefact that proves it, plus the clauses it cannot satisfy, named.
---

# Clause Registry

> A compliance table written in prose rots in silence. Rename a function or delete a script and the row still claims evidence that no longer exists. This registry names a path and a string for every row, and the validator reads the tree, so a dangling row turns the gate red.

The registry is `labs/clause-registry.json`. The validator is `scripts/clause-registry.js`.

The shipped form of the same map is `lib/conformance/iso27001.json`, which
`vant conform --profile iso27001` walks and `node scripts/conformance-registry.js
--registry lib/conformance/iso27001.json --check` validates. A pin in
`tests/iso27001-controls.test.js` refuses a drift between the two files.

```bash
node scripts/clause-registry.js            # validate, then print the map
node scripts/clause-registry.js --check    # validate only, exit 1 on a problem
node scripts/clause-registry.js --json     # resolved rows as JSON
```

## What a row holds

Each clause names four things:

- an id, shaped `A.<n>.<n>` and unique in the file;
- a mechanism, which is the artefact that does the work: a doc, a `lib/` module, a `scripts/` gate, a test or a workflow;
- an optional `contains` string, so the row points at a named function or heading and not only at a file;
- an evidence artefact, which is what a reviewer reads to see the mechanism act.

The validator refuses nine ways a row can go false: a bad id, a duplicate id, a clause with no mechanism, a mechanism path that does not exist, a path that exists but does not hold the named string, an evidence path that does not exist, a path that resolves outside the tree, a gap that names a mechanism, and a mapped id listed again as a gap. An unreadable or non-JSON file exits 2, because "cannot measure" is not "all clear".

## The mapped clauses

| clause | title | mechanism | evidence |
|---|---|---|---|
| A.5.1 | Policies for information security | `.github/SECURITY.md` | `scripts/check-claims-tests.js` |
| A.5.7 | Threat intelligence | `scripts/cve-clock.js` | `tests/cve-clock.test.js` |
| A.5.15 | Access control | `lib/gate.js` `checkCapability` | `scripts/capability-matrix.js` |
| A.5.17 | Authentication information | `lib/encrypt.js` `hmacSign` | `tests/encrypt.test.js` |
| A.5.24 | Information security incident management planning | `docs/operations/incident-response.md` | `labs/archives/docs/tabletop-2026-12.md` |
| A.5.28 | Collection of evidence | `lib/audit.js` `verify` | `tests/audit-chain-truncation.test.js` |
| A.5.33 | Protection of records | `docs/security/erasure.md` | `tests/erasure-chain.test.js` |
| A.5.34 | Privacy and protection of personal data | `lib/redact.js` | `docs/security/privacy.md` |
| A.8.2 | Privileged access rights | `lib/sandbox.js` `can` | `tests/sandbox.test.js` |
| A.8.8 | Management of technical vulnerabilities | `scripts/sbom.js` | `docs/security/advisories.md` |
| A.8.10 | Information deletion | `lib/erasure.js` `subjectRef` | `tests/erasure-chain.test.js` |
| A.8.12 | Data leakage prevention | `scripts/scan-leaks.js` | `docs/security/egress.md` |
| A.8.16 | Monitoring activities | `scripts/doctor-security.js` | `docs/security/clock.md` |
| A.8.24 | Use of cryptography | `lib/encrypt.js` `signToken` | `docs/security/encryption.md` |
| A.8.25 | Secure development life cycle | `scripts/branch-protection.js` | `.github/workflows/test.yml` |
| A.8.26 | Application security requirements | `scripts/model-authority-scan.js` | `docs/security/model-output-law.md` |
| A.8.28 | Secure coding | `scripts/audit-runtime.js` | `docs/security/structural-scans.md` |
| A.8.32 | Change management | `scripts/cadence.js` `cadenceFindings` | `tests/cadence-gate.test.js` |

## The gaps this registry names

A clause this tree does not satisfy lives under `gaps`, never under `clauses`. A gap carries a reason and no mechanism. Listing one is the honest half of the map: a registry that only holds green rows says nothing about the clauses nobody wrote.

- A.5.29 Information security during disruption: no tested continuity plan. A single install has no failover path, and no drill proves a recovery time.
- A.5.30 ICT readiness for business continuity: no recovery objective is stated or measured. Backups are verified for integrity, not for a restore time.
- A.6.3 Awareness, education and training: an organisation trains people. This repository has no training record to point at.
- A.7.4 Physical security monitoring: physical access is outside what a software tree can show. The hosting provider holds this control.
- A.8.14 Redundancy of processing facilities: the shipped posture is one node. The mesh can hold peers, but no pin proves redundancy or a failover.

## The ISO 9001 companion

The quality clauses have their own registry: `lib/conformance/iso9001.json`, documented by `lib/conformance/iso9001.schema.json` and validated by `scripts/conformance-registry.js`. It lives under `lib/` because `vant conform` reads it at run time. The package tarball ships `index.js`, `NOTICE.md`, `bin/`, `lib/`, `docs/security/known-gaps.md`, `web/dashboard/`, `web/relay/`, `web/kit/` (including the frontend lockfiles), `packs/public/`, `models/public/`, and the example configs (`config.example.ini`, `settings.example.ini`, `mood.example.ini`, `.env.example`); it does not ship `models/private/`, `packs/control/`, `web/home/`, `labs/`, `scripts/`, or `tests/`. A row names a clause, the mechanism that does the work, the record a reviewer reads, and the test that walks the clause:

```json
{ "clause": "8.7", "title": "Nonconformity is contained and recorded",
  "mechanism": { "path": "lib/carriers.js", "contains": "receiptRef: routeRootId" },
  "record": "a records[] row { stage, verdict, receiptRef, at } whose verdict IS the typed refusal",
  "test": "tests/iso9001-carriers.test.js" }
```

The binding runs both ways. Every row's test must declare `clause('<id>'`, and every clause the test walks must have a row, so an assertion without a row fails and a row without an assertion fails. `tests/iso9001-carriers.test.js` also reads the registry and refuses a clause the registry does not list. The registry names three clauses this tree cannot evidence (6.1 risks, 7.2 competence, 9.2 internal audit) under `gaps`, because a map that only holds green rows says nothing about the clauses nobody wrote.

The pins are in `tests/conformance-registry.test.js`, D1 to D14. D1 and D2 grade the committed file and its rows, D3 pins the schema and validator required-key lists to each other, D4 to D10 build a broken registry and assert the named refusal, D11 pins the test-file binding, and D12 to D14 grade the CLI exit codes: 0 on a clean file, 1 on a dangling row, and 2 when the file cannot be read, because unmeasurable is not all clear. The schema ships as JSON Schema for other tools, and the validator enforces the same rules without a new dependency.

## What this is not

This is a mapping, not a certificate. ISO 27001 certifies an organisation against an audited management system; no file in a repository can do that. The validator proves that a path exists and, when a string is named, that the string is in the file. It does not prove the artefact satisfies the clause: that is the reviewer's decision, and each row's `note` records the reason it was taken.

The pins live in `tests/clause-registry.test.js`. C1 and C2 grade the committed registry and its rows, C3 to C9 build a broken registry and assert the named refusal, so a validator that only checked JSON syntax fails them, and C10 and C11 grade the CLI exit code on the clean and broken registries, because a gate that always exits 0 cannot fail a build.
