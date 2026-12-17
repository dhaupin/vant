---
version: 0.8.6
permalink: /operations/sbom
layout: default
title: SBOM
nav_order: 79
description: A CycloneDX inventory of every package this build resolves, generated from the lockfile, deterministic byte for byte, with the counting rule and the blind spots stated.
---

# SBOM

`scripts/sbom.js` answers a question the other licence and dependency gates cannot: what exactly is in this artifact, in a form a vulnerability feed can match. It emits [CycloneDX 1.5](https://cyclonedx.org/docs/1.5/json/) JSON: one component per resolved package with a purl, a licence expression and a `bom-ref`, plus the dependency graph so a CVE for a transitive package can be traced to the thing this repository ships.

The source of truth is `package-lock.json` (lockfileVersion 3), not a second copy of the dependency list. npm records each resolved package's version, licence and declared dependencies there, so the document cannot disagree with what `npm ci` installs. `node_modules` is read for one question the lock cannot answer: is the package actually on disk.

## Running it

```bash
node scripts/sbom.js                 # human summary
node scripts/sbom.js --json          # the document on stdout
node scripts/sbom.js --out .github/sbom/vant-os.cdx.json
node scripts/sbom.js --check         # fail when the committed copy drifted
node scripts/sbom.js --root <dir> --lock <file>
```

Exit codes: `0` clean, `1` a package the lock cannot identify or a stale `--check` copy, `2` a tool fault (an unreadable lock, an unwritable output path). A licence gap is not a refusal: loss of an identifier is reported, not hidden.

## This tree, measured

| Row | Count |
| --- | --- |
| lock entries | 188 |
| components | 184 |
| nested duplicates folded | 4 |
| present in `node_modules` on this checkout | 0 (`node_modules` is not installed here; the script reports the live count) |
| marked `scope: excluded` (build and test only) | 180 |
| graph edges over 184 nodes | 238 |
| licences recorded as `NOASSERTION` | 3 |

The four shipped packages are `gamestruct`, `jsqr`, `qrcode-generator` and `yaml`; the other 180 are the toolchain. The four folded entries are `semver@6.3.2` (twice), `eslint-visitor-keys@5.0.1` (three times) and `string-width@7.2.0` (twice): the lock resolves the same name and version at more than one path, and a purl is one package, so they are one component with one identity.

The counting rule is arithmetic anyone can re-run:

```text
lock entries (188) = components (184) + folded duplicates (4) + problems (0)
```

A fixture pin asserts that identity, so a component that silently disappears fails the suite instead of shrinking the document.

## Determinism

The same tree produces the same bytes. Components are sorted by `bom-ref`; keys are written in a fixed order; no `metadata.timestamp` is emitted, because a clock inside an artifact that is compared between builds is a drift machine; and `serialNumber` is a UUID derived from the document's own content. An unchanged tree keeps its serial, a version bump changes it, and `--check` is therefore a real comparison rather than a comparison with the time.

Two pins grade that: two real CLI runs byte-match, and the string `timestamp` never appears in the output.

## `NOASSERTION` is a count, not a guess

Three packages in this tree record `SEE LICENSE IN LICENSE` instead of an SPDX id (`monoforge`, `packstruct`, `poststruct` - the struct family ships its own LICENSE file, which is why `NOTICE.md` carries the same three rows with the same reason). A pointer is not a grant, so the document says `NOASSERTION` and the summary prints each package and why. The value is never invented and the package is never dropped: a consumer's scanner should see the gap, and a human decides what it means.

A lock value that is not an SPDX-shaped id becomes `NOASSERTION` the same way. A package with no name or no version is different: it cannot be matched by any feed, so it is a typed refusal and the run exits `1`, naming the lock key.

## What the document cannot see

- **Inside a tarball.** A package that vendors a copy of another library is one component here, not two. Only a scan of the installed files would find the second.
- **Native and system libraries.** A `node-gyp` build, `libc`, an OpenSSL the runtime links are outside the npm graph.
- **Licence compatibility.** The document states which licence is declared, not whether it combines with MIT. That judgement is not automatable today and is not claimed here.
- **The `web/*` flavours.** Each frontend is its own install with its own lockfile (the one-way boundary), so this document describes the pod. A frontend's inventory is a separate run with `--root web/<app>`.

## Keeping the copy honest

`--check` compares the emitted document with a committed copy and fails on the first differing line, printing both sides. The copy is not committed by the generator: a dependency change should be a deliberate act in a review, so the sequence is

```bash
node scripts/sbom.js --out .github/sbom/vant-os.cdx.json
node scripts/sbom.js --check
```

and the two files travel in the same commit. The pins in `tests/sbom.test.js` grade the artifact rather than the intent: required CycloneDX fields, purl encoding for scoped names, graph closure (every edge points at a component the document names), resolution order for a nested duplicate, and the counting rule above.
