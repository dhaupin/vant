---
version: 0.8.6
permalink: /security/dependency-admission
layout: default
title: Dependency Admission
nav_order: 142
description: What a new dependency must prove before it lands, the ledger row template, and the per-lane size budget the gate enforces.
---

# Dependency admission

`scripts/audit-deps.js` is the dependency ledger. The ledger records a decision after it was made. The admission gate makes a **new** dependency prove itself before it lands.

## Run the gate

```bash
npm run lint:deps -- --require-new
```

To grade a candidate manifest without touching the live tree:

```bash
node scripts/audit-deps.js --require-new --manifest path/to/package.json
```

The gate exits `0` when every new dependency has a complete ledger row and fits its lane budget. It exits `1` with a named failure otherwise, and `2` when the manifest cannot be read.

## The baseline

The 17 rows that existed when the gate landed are grandfathered. The gate skips them, so the current fleet passes unchanged. The check applies to every dependency added after that set.

A dependency that is declared but has **no** row still fails the full census, as it always did.

## Row template

A new row in the `LEDGER` object in `scripts/audit-deps.js` names five fields, plus three review fields:

| Field | What it answers |
|-------|-----------------|
| `lane` | Where the dep serves: `code`, `ci`, `config`, `peer` or `record`. |
| `license` | The licence the reviewer accepted. |
| `why` | The job the dep does, in one honest sentence. |
| `size` | The unpacked size, in bytes or as a `180 KB` / `2 MB` value. |
| `alternatives` | What you ruled out, and why. |
| `reviewedAt` | The date the reviewer accepted the dep, as `YYYY-MM-DD`. |
| `reviewedBy` | Who accepted it (a non-empty name). |
| `reviewBy` | The date the next review is due, as `YYYY-MM-DD`. It must be after `reviewedAt` and at most 180 days later (`MAX_REVIEW_DAYS`). |

```js
'example-dep': {
    lane: 'code',
    license: 'MIT',
    why: 'runtime dep: the one parser the format lane reads',
    size: '180 KB',
    alternatives: 'the in-tree parser cannot read this format; a hand-written one is larger than the dep',
    reviewedAt: '2026-12-27',
    reviewedBy: 'maintainer',
    reviewBy: '2027-06-25',
    note: 'the longer note the census prints',
},
```

The gate checks that the fields are present and that `size` fits the lane. It does not judge whether `why` or `alternatives` are true. A human reviewer does that. The gate stops a silent addition, not a dishonest sentence.

## Review clock

The offline census (`npm run lint:deps`) and `--require-new` enforce the review clock for every dependency outside the frozen baseline. A post-baseline row fails when:

- `reviewedAt`, `reviewBy` or `reviewedBy` is missing or empty;
- a date is not a real `YYYY-MM-DD` date;
- `reviewBy` is not after `reviewedAt`, or is more than 180 days after it;
- `reviewedAt` is in the future; or
- `reviewBy` has passed (the message names the days overdue).

Use `--now YYYY-MM-DD` to freeze the clock for a pin. The 17 baseline rows are grandfathered and carry no review fields.

## Provenance check

`--provenance-check` (also `npm run audit:deps:provenance`) grades only post-baseline dependencies. For each one it reads the resolved version from `package-lock.json`, fetches the registry packument (the registry is `VANT_DEPSTRUCT_REGISTRY`, default `https://registry.npmjs.org`), and fails when:

- the resolved version is absent from the packument;
- `dist.integrity` is missing or is not a readable `sha512-...` SRI digest;
- `dist.attestations` is missing, does not name SLSA provenance, is not under `/-/npm/v1/attestations/`, or its URL path does not name this exact package and version;
- `dist.signatures` is missing or an entry has no `keyid` or no valid base64 `sig`; or
- the registry license disagrees with the `license` the ledger row declares.

When the packument passes, the check fetches the attestation bundle from the same configured registry and fails when:

- the response has no attestations array or no SLSA provenance entry matching the packument's predicate type;
- the DSSE envelope is not `application/vnd.in-toto+json` or its base64 payload is not a valid in-toto Statement;
- the statement subject does not name this package and version with a `sha512` digest equal to the hex digest of `dist.integrity`;
- the DSSE signature does not verify against the public key of the bundle signing certificate, or that certificate is missing or unparseable;
- the certificate issuer does not name Sigstore, the bundle has no transparency-log entry with `integratedTime`, or that time falls outside the certificate validity window.

This binds the attestation to the tarball digest and verifies the DSSE signature against the certificate in the bundle. It does **not** verify the full Sigstore trust chain: there is no pinned Fulcio trust root, no Rekor inclusion proof or signed checkpoint check, no TUF root update, and no verification of the registry integrity-signature key. Run `npm audit signatures` when full Sigstore trust-chain verification is required.

Exit codes: `0` pass, `1` verification failure, `2` registry or input fault (a tool fault, never a clean bill). With zero post-baseline dependencies the check exits `0` and makes no registry call. CI runs it in the `audit-dev` job.

## Size budget

A dependency that ships in the artifact gets the tightest leash.

| Lane | Budget |
|------|--------|
| `code` | 1 MiB |
| `ci` | 4 MiB |
| `config` | 1 MiB |
| `peer` | 512 KiB |
| `record` | 512 KiB |

A 2 MB dependency on the `code` lane fails. A CI tool that never enters the artifact may be larger.

## What this gate is not

- The offline census (`npm run lint:deps`) does not fetch the registry. Licence, size and maintenance declarations are checked for presence and plausibility there; `--provenance-check` is the separate registry lane, and it checks integrity-bound bundle structure, DSSE signature math against the bundle certificate, and certificate/time consistency, but not the full Sigstore trust root or Rekor inclusion proof. Run `npm audit signatures` when you need the full trust chain verified.
- It does not replace `npm audit`. The shipped and dev-chain advisories are separate lanes (`npm run audit:dev`).
- It does not block a dependency that already has a row. Changing a row is a reviewed diff, not a gate event. The review clock only forces a periodic re-review of a post-baseline row; it cannot prove the publisher stayed honest between reviews.

The pins are in `tests/dep-admission.test.js`, `tests/known-gap-dep-review-clock.test.js` and `tests/audit-deps-dev.test.js`.
