---
version: 0.8.6
permalink: /legal/license-policy
layout: default
title: License policy
description: The dependency license policy, its classes, its dated exceptions, and the gate that fails CI on a denied component
nav_order: 126
---

# License policy

Vant ships under MIT. Its dependencies carry their own obligations, and a copyleft package that arrives transitively can obligate the published artifact without anyone choosing it. This page states the policy that prevents that surprise: what is allowed, where the boundary sits, and how a decision gets recorded.

## The gate

`node scripts/license-policy.js` grades every resolved package against `labs/licenses.json`.

- The default input is the committed CycloneDX SBOM, `.github/sbom/vant-os.cdx.json`.
- `--lock package-lock.json` grades a lockfile instead. Use it after a dependency change, before the SBOM is restamped.
- `--json` prints the report as data, for a tool that wants it.
- Exit 0 means every component is allowed. Exit 1 means a disallowed class or a stale exception. Exit 2 means the policy itself cannot be applied (a tool fault, never a pass).

The gate runs offline. It reads two files and compares them.

## Classes

| Class | Meaning | Default |
| --- | --- | --- |
| `permissive` | No obligation beyond keeping the notice. Includes `CC-BY-4.0` for data: attribution only, which `NOTICE.md` already carries. | allowed |
| `weak-copyleft` | The obligation attaches to the covered files or the package itself, not to this repository's MIT code (`MPL-2.0`, `EPL-2.0`, `LGPL-*`). | refused |
| `strong-copyleft` | A combined, distributed artifact must carry the same terms (`GPL-*`, `AGPL-*`, `SSPL-1.0`, `OSL-3.0`). | refused |
| `unknown` | The record carries no SPDX id: a file pointer (`SEE LICENSE IN LICENSE`), a missing field, or an id nobody has decided on. | refused |

The policy lists the SPDX ids of each named class and states why the boundary sits there. `unknown` is the fallback for anything no class names. An id listed in two classes, a named class with no written reason, or a name in `allowedClasses` that is not a class is a tool fault. The gate refuses to run rather than guess.

## Exceptions

An exception is a written decision, not a blanket exemption. It has three fields:

```json
{ "package": "monoforge", "license": "NOASSERTION", "why": "the tarball ships its own LICENSE file, so the lock records a pointer; read by hand on 2026-12-13" }
```

- Name a `package` to agree one package, or only a `license` to agree that license for every package that declares it.
- `why` must say why. A short reason, or none, is a tool fault.
- `NOASSERTION` covers the two spellings of a pointer: the SBOM says `NOASSERTION`, the lock echoes the file text.
- An exception that matches no component fails as **stale**, like the `ALLOW` list in `NOTICE.md`. The list cannot rot.

Today the policy carries four exceptions: one per-license exception for `MPL-2.0` (today used by the build-only `resvg-js` platform bindings; file-scoped, so it does not touch this repository's code), and three per-package exceptions for the struct-family tarballs whose lock value is a LICENSE pointer.

## Expressions

An SPDX expression is graded by its own logic. `(MIT OR GPL-3.0-only)` passes: the consumer may choose MIT. `MIT AND GPL-3.0-only` fails: every obligation applies. Parentheses are stripped, not parsed as a tree; the grader splits on `OR` before `AND`, so a mix inside parentheses is not evaluated with SPDX precedence. `(MIT OR GPL-3.0-only) AND Apache-2.0` passes on `MIT` alone. The tree uses no nested expressions today; do not use parentheses to group a mix of `OR` and `AND`.

## Reviewing a change

The policy is reviewed with the release, and `reviewed` is the date of the last review. To agree a new exception:

1. Read the package's actual LICENSE file. The SPdx id in the lock is a claim, not a reading.
2. Add the exception with a reason that a later reviewer can check.
3. Run `node scripts/license-policy.js` and keep the output with the change.
4. Update `reviewed`.

## What the gate cannot see

- **The installed bytes.** It grades what the lockfile and the SBOM record. A package that declares MIT and ships different terms is a supply-chain review, not a license scan. `scripts/sbom.js` records what npm resolved; the license text itself is the reviewer's job.
- **A build tool that never lands in the SBOM.** Anything outside `package-lock.json` (a Docker base image, an apt package, a downloaded binary) is not graded here.
- **The runtime of another process.** An MCP server or a sidecar that runs a differently licensed program is outside this repository's dependency graph.
- **Nested declarations.** A package that bundles a differently licensed file does not declare it in its `license` field, so the gate sees the declared license only.

## Wiring

The real-tree pin (`tests/license-policy.test.js` P13) grades the committed SBOM on every test run, so a dependency change that brings a refused class fails the wall. CI also runs `node scripts/license-policy.js` right after `node scripts/sbom.js --check` in the Structural scans step of `.github/workflows/test.yml`, so a refused class or stale exception fails the job directly.
