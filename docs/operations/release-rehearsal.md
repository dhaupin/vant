---
version: 0.8.6
permalink: /operations/release-rehearsal
layout: default
title: Release rehearsal
description: One command that runs the documented release path from a clean directory outside any checkout, against the tarball the tree packs, and grades every release sheet number against it with no tolerance.
nav_order: 141
---

# Release rehearsal

The release path is documented across `release/v0.8.6-owner-steps.md`, `docs/operations/release.md` and the workflow files, and until 0.8.6 nobody had run the whole thing from a clean machine in one go. Every step had been exercised somewhere; the sequence had not. The rehearsal is that sequence, in one command, against the artifact the tree actually packs.

```bash
scripts/release-rehearsal.sh                 # the whole path, temp work dir, nothing left behind
scripts/release-rehearsal.sh --head <sha>    # name the head in the report
scripts/release-rehearsal.sh --only sheets   # one step (this is also the test seam)
scripts/release-rehearsal.sh --keep          # keep the install and the logs
```

It is read-only. It never tags, never publishes, never promotes, and never edits a sheet: when a sheet number disagrees with the tarball it prints both numbers and a ready-to-paste row, then exits 1.

## What it runs, in order

Each step prints one line, `PASS` or `FAIL`, with its own measurement. A failure prints the step's last words - the tool's own sentence, stripped of colour - and exits non-zero on the first one.

| step | what it grades |
|---|---|
| `preflight` | `node`, `npm`, `git`, `tar`, `sha256sum` and `curl` are present, node meets `engines.node`, the tree version |
| `pack` | `npm pack` this tree: entries, packed bytes, unpacked bytes, `sha256`, version |
| `sheets` | every release sheet number against that tarball, no tolerance (below) |
| `install` | `npm i` the tarball into a clean directory outside any checkout; `vant --version` equals the tarball's version |
| `doctor-before-init` | `vant doctor` exits 0 with 17 checks, the known-gaps row states 3 gaps, and `secret-file-permissions` **warns** |
| `init` | `vant init --yes` |
| `doctor-after-init` | the same 17 checks; `secret-file-permissions`, `brain-at-rest` and `audit-head-strict` are now passes, and the warn set is exactly `audit-anchor auth-door brain-history memory-strict` |
| `health` | `vant health` exits 0 and prints a verdict that is not `FAIL` or `UNKNOWN` |
| `qc` | `vant qc` exits 0 with `0 failed` (its summary line is printed even when clean, unlike test-all's) |
| `test-all` | `vant test-all` exits 0, prints no `Failed: N` block, and its own `Passed: N/M` has N = M |
| `dashboard` | `npm ci` and `npm run build` inside the tarball's `web/dashboard`, then boot the pod's MCP door with `VANT_MCP_SERVE_WEB` and require `GET /` to answer 200 with the app's `<title>` (not the door's JSON 404) |

The two doctor steps are deliberately the same install, before and after `vant init`. A run that only graded the post-init tree could not show that `vant init` is what clears the secret warnings, and a run that only graded the pre-init tree would call a healthy install broken.

## The sheets are the claim, the tarball is the measurement

A release sheet states five numbers about one tarball: entry count, packed bytes, unpacked bytes, `sha256`, and the version in the file name. The rehearsal reads all five from `release/v0.8.6-owner-steps.md` and the last row of the per-head table in `release/v0.8.6-rc-package-docker.md`, and compares them with the tarball it just built. There is no tolerance and no rounding: a mismatch fails the step and names both numbers.

```text
owner entries: tarball 947, sheet 943
owner sha256: tarball f077acf6..., sheet 6b30089b...
rc entries: tarball 947, sheet 943
```

The two sheets must also agree with each other. A tarball that matches one sheet and not the other is a hand edit, not a stale measurement, and that is a different bug.

When the numbers move - and they move with every merge that touches a packaged file - the run prints the two rows to paste:

```text
- `npm pack --pack-destination <tmp> --json` at `72868df1`: `vant-os-0.8.6.tgz`, **947 entries**, **6,719,642 bytes packed**, **19,688,506 bytes unpacked**, SHA-256 `f077acf6...`.
| `72868df1` | 947 | 6,719,642 | 19,688,506 | `f077acf6...` |
```

The head in a sheet is context, not a gate: the numbers are a property of the tree, so a sheet measured one commit back with identical bytes still passes and the run says so.

## What the first full run found

The rehearsal exists because a documented path can be documented and not work. Its first run on the 0.8.6 tree failed at the dashboard step: `web/dashboard`'s build script ran `node ../../scripts/require-app-deps.js`, and `scripts/` is excluded from the tarball, so `npm run build` in an installed dashboard died with `Cannot find module .../scripts/require-app-deps.js`. `npm ci` had worked, the lockfile had shipped, and the page said the tarball carried buildable frontend sources - the build was one file short. The first fix shipped that one file through the release ladder's `--allowed` list; the release lane's `G4` refused it, correctly: `scripts/` is the dev toolbox and does not ship. The guard now lives where the apps can reach it inside the artifact - `web/kit/scripts/require-app-deps.js`, a presence guard with no dependencies of its own - and every app calls `node ../kit/scripts/require-app-deps.js`. One copy, no ladder exception, and `tests/app-deps-preflight.test.js` grades the command each app actually runs.

## What this run cannot see

- **The tag, the publish and the promotion.** They are the owner's, and the rehearsal never touches them. `docs/operations/release.md` and `release/v0.8.6-owner-steps.md` carry that ladder.
- **The Docker image.** It needs a Docker engine; `docker.yml` builds and boots the real image in CI, and `release/v0.8.6-rc-package-docker.md` records the static checks a machine without an engine can still do.
- **The webhook, Telegram, GitHub and model providers.** A clean machine has no credentials, and a rehearsal that needed them would not be runnable before a tag.
- **The registry.** `install` installs the local tarball, so the run grades the bytes about to be published, not the bytes npm serves after the publish. `verify-release.cjs --npm` is the post-publish half.
- **A flaky `vant test-all`.** Seen once on a loaded machine (four `search` checks, exit 1) and not reproduced in a dozen clean runs; `bin/test-all.js` truncates each failure to 30 characters, so that run could not name its own cause. The rehearsal prints the step's full output, so the next sighting carries the sentence.

## The inherited environment is dropped

The rehearsal unsets every `VANT_*` variable it inherits and prints what it dropped. A pinned `VANT_BRAIN`, a quiet gate or a strict mode from the calling shell would grade this shell rather than a clean install, and a rehearsal that silently grades the wrong thing is worse than no rehearsal.

The work directory must be outside every checkout. It defaults to a temp dir and is removed on exit unless `--keep` is passed; a directory inside the checkout is refused by containment, because it would resolve the checkout's `node_modules` and its brain instead of the artifact.
