---
version: 0.8.6
permalink: /security/evidence-bundles
layout: default
title: Evidence Bundles
nav_order: 137
description: How an evidence artefact gets a recorded byte identity and an audit-chain row, what the bundle refuses, and the two things it cannot prove.
---

# Evidence bundles

Several artefacts in this tree are called evidence: the capability matrix, the clause registry, the crashtest census, a release manifest. Until this landed, none of them carried a record of the bytes it had when a reviewer read it, and no evidence artefact had a row in the audit chain. So "the matrix says X" was a claim about a file that can change after the claim is made.

A bundle fixes that in two steps: hash the bytes, then record the hash in the chain.

## Build

```bash
node scripts/evidence-bundle.js build out/evidence --name release-0.8.6 \
    labs/capability-matrix.md labs/clause-registry.json --anchor
```

The bundle directory holds two files:

| File | Content |
|---|---|
| `manifest.sha256` | one `<sha256>  <path>` row per artefact, sorted by path, in `sha256sum` format |
| `manifest.json` | the bundle name, the tree root, the row count, the byte total, the build time, the rows, and `manifestSha256` |

`manifestSha256` is the sha256 over the manifest text, so the manifest has a single address: the name of the bundle is a digest, not a label.

The artefacts are **not copied**. The manifest pins the bytes where they live, and `verify` re-reads them. A copy would be a second artefact that can drift from the first.

## Anchor

`--anchor` appends one row through `lib/audit.log`:

```json
{ "action": "evidence:bundle",
  "data": { "name": "release-0.8.6", "manifestSha256": "…", "files": 2, "bytes": 18422, "builtAt": "…" } }
```

The ledger row is the durable half. A manifest file can be rewritten together with the artefact; a chain row cannot be edited without breaking the digest of the row that follows it, which `audit.verify()` reports. `verify --anchor` looks the row up by name and compares the digest.

## Verify

```bash
node scripts/evidence-bundle.js verify out/evidence --anchor
# evidence-bundle: PASS "release-0.8.6" 2 file(s) match 3f2a… (anchored)
```

It answers one question: are these the bytes that were pinned, and does the chain still hold that digest?

## What it refuses

Every refusal below is a finding (exit 1), not a crash:

- a path that is absolute, empty, or escapes the tree with `..`, because a CLI argument and a manifest are both untrusted input;
- the same path named twice: two hashes, one file, no answer;
- a missing artefact, or a byte that changed, named by path;
- a header digest that disagrees with its own rows, or a `manifest.sha256` that disagrees with `manifest.json`;
- an anchor that does not exist, or one that holds a different digest.

An empty set exits 2: a pin over nothing verifies nothing.

## What it cannot prove

1. **It does not grade the artefact.** A bundle proves the bytes did not change. It says nothing about whether the matrix is correct or the registry is complete.
2. **It does not sign the anchor.** The chain is tamper-evident against an editor of the ledger and the head anchor is HMAC-signed when `VANT_TOKEN_SECRET` is set, but a party that can rewrite both the ledger and the key can still rewrite history. A detached signature over `manifestSha256` published somewhere else is the next step, and it is not built.

## Pins

`tests/evidence-bundle.test.js`, 12 pins. E1/E2 are controls (a build and a clean verify must pass). E3 to E8 and E10 to E12 each damage one input the tool claims to check: one appended byte, a deleted file, a duplicated path, a header digest, the manifest text, an empty set, a chain digest that moved, an escaping argument, and a `..` row injected by hand. E9 is the chain half. The suite header says plainly that the tool did not exist before this change, so the pins guard the shipped behaviour rather than flipping against an older one.
