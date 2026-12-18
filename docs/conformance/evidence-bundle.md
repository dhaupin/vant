---
version: 0.8.6
permalink: /conformance/evidence-bundle
layout: default
title: Conformance evidence bundle
description: Build a dated, hashed bundle of what this brain recorded per quality clause, hand it to an auditor, and re-check it offline.
nav_order: 93
---

# Conformance evidence bundle

`vant conform` turns the clause map in `lib/conformance/iso9001.json` into an artefact an auditor can hold: one dated record list per clause, a clause matrix, and a manifest that hashes every file. The map says which mechanism does the work; the bundle says what this brain actually did in a window.

## Build

```bash
vant conform --profile iso9001 --since 2026-11-01 --out evidence.zip
```

The command prints the clause counts, the bundle path and the manifest digest. It exits 1 when any clause has no record in the window. The bundle is still written, so the gap is visible rather than hidden.

`--since` takes `YYYY-MM-DD` or an ISO timestamp and defaults to 30 days ago. `--out` defaults to `conformance-iso9001-<today>.zip`.

## What is inside

| File | Contents |
|---|---|
| `manifest.json` | Profile, window, counts, per-clause verdict, and the sha256 and byte length of every other entry |
| `matrix.json` | The clause matrix and the map's named gaps |
| `evidence/<clause>.json` | The dated rows that evidence that clause, each with its source and a reference |

## How a row counts as evidence

A row is evidence for a clause when its dated surface is the surface the clause's mechanism lives on, or when the row text names a typed code the clause's record names. The surfaces are read from the tree:

- the traveler pin ledger and the retained traveler bodies evidence the traveler and carrier clauses;
- the audit ledger evidences the audit clauses.

A row proves the mechanism ran at that time. It does not prove the clause is satisfied; that decision stays with a reviewer, as the map's notes say. A clause with no matching row in the window is reported `UNEVIDENCED` and the command exits 1.

## The ISO 27001 profile

A second profile walks the same machinery over `lib/conformance/iso27001.json`: the ISO/IEC 27001:2022 Annex A controls this tree can evidence. The clause ids are `A.<n>.<n>`, and the map declares that prefix, so one validator serves both profiles.

```bash
vant conform --profile iso27001 --out iso27001.zip
```

Every row names the mechanism, the record a reviewer reads, and the test that walks it: `tests/iso27001-controls.test.js`. A control the test walks with no row fails the registry gate, and a row whose test never walks it fails too. Controls this tree cannot evidence are listed under `gaps` in the map, copied into `matrix.json`, and counted in the manifest (`counts.gaps`) - a bundle that hides its gaps is not a conformance artefact.

The map mirrors `labs/clause-registry.json` one for one, and a pin in the suite refuses a drift between the two.

## Verify

```bash
vant conform --verify evidence.zip
```

Verification re-reads the archive, checks every listed entry against its manifest digest and byte length, refuses an entry the manifest does not list, and refuses a JSON file that does not parse. A flipped byte fails here.

## The honest limit

Without a key, the bundle proves internal consistency, not authorship: someone who rewrites a record and its manifest digest produces a consistent bundle.

Set `VANT_TOKEN_SECRET` before `vant conform` and the manifest carries an HMAC over its own body. Run `vant conform --verify` with the same key so verification checks that HMAC; a later edit then fails unless the editor also holds the key. Verification without the key still checks the internal digests, but cannot detect a manifest rewritten together with its digests; verification with the key set refuses a manifest that carries no HMAC. The manifest states which of the two modes produced it, so a reader does not have to guess.
