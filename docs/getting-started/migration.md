---
version: 0.8.6
permalink: /getting-started/migration
layout: default
title: Migration Guide
nav_order: 20
description: Moving an old single-brain install to the multi-brain layout. What runs automatically, what you do, and the safety contract.
---

# Migration Guide

> One import, zero hand-moving of files: how a legacy (single-brain) install
> becomes a multi-brain install. The multi-brain layout is the defining
> data shape of the axolotl line you are now running (v0.8.6).

## What changed (the axolotl line, first shipped in v0.8.6)

Current Vant stores brains in per-brain directories with a persisted stack, instead of one flat brain:

```text
models/
  public/<brain>/          markdown brain files, per brain
  private/<brain>/         private brain files, per brain
  state.json               { "stack": ["vant"], ... }
```

A legacy install keeps its files flat in `models/public/` (and `models/private/`) with no stack in `models/state.json`. That shape is what the migration detects.

## Do you need to do anything?

Probably not. On the first `vant start` after upgrading, the migration runs automatically before anything else and prints a banner telling you what it found and which brain name it used. Your memory content is imported, not rewritten, and git history keeps every previous state of every file.

If you prefer to look before it runs, preview the moves:

```bash
vant migrate --dry-run    # what would move, touches nothing
vant migrate --status     # layout version, pending steps, detection evidence
```

Already-multi-brain trees are a no-op: `vant migrate --status` reports up to date and changes nothing. `vant health` also tells you when a tree is still legacy.

## The manual path

```bash
vant migrate --status                       # what's pending and why
vant migrate --dry-run                      # preview the moves, no changes
vant migrate --apply --brain-name mybrain   # choose the name and apply the import
vant migrate --apply                        # apply the import
vant start --no-migrate                     # start without the auto-import (advanced)
```

`vant start` runs the same migration automatically (it invokes `vant migrate --apply`); `--no-migrate` skips it. The full flag list is in the [CLI Reference](/vant/reference/cli).

## How your brain gets named

The imported brain needs a name, chosen in this order:

1. `--brain-name <name>` if you pass it
2. `VANT_BRAIN`, if your environment sets one
3. the default: `vant`

Names are segment-validated. A hostile or invalid name falls back to the default instead of failing the import. The `vant migrate --apply` output and the `vant start` banner name the brain they imported; `vant migrate --status` shows whether layout work is still pending.

## The safety contract

| Guarantee     | What it means                                                        |
|---------------|----------------------------------------------------------------------|
| Content-based | Detection reads your files, never trusts a marker alone              |
| Existing-wins | A live brain file is never clobbered by the import                   |
| Symlink-safe  | The import never follows links out of `models/`                      |
| Verified      | The import must read back through the real loader before it succeeds |
| Marked honestly | If verification fails, the success marker is withheld and the next run retries |
| Idempotent    | Re-runs are no-ops; a missing marker falls back to content detection for crash recovery |

In practice this means a broken import never reports success, and running `vant migrate --apply` twice cannot corrupt anything.

## Verify after the import

```bash
vant migrate --status   # should report up to date
vant health             # no legacy warning
```

MCP clients can ask the same question with the `brain_migration_status` tool, listed in [MCP Tools](/vant/reference/mcp-tools). The new layout itself, stack reads, and dual-mode reads are documented in [The Brain](/vant/memory/brain) and [Multi-brain](/vant/multi-agent/brains).

## Upgrading from a published release (0.8.4 and earlier)

Releases before the axolotl line keep the brain **inside the package**, not in `./models`:

```text
node_modules/vant/models/public/*.md        the shipped corpus, flat
node_modules/vant/models/v0.5.0/            YOUR brain, by category
  identity.yaml  learnings/  memories/  decisions/  todos/
```

Nothing outside the package is read, so an in-place upgrade (`npm i -g vant-os`, or a fresh
install over the old one) starts a **new, empty brain**. The old one is still on disk, but only
until `npm prune` or a clean reinstall removes the package that holds it.

Copy it out **before** the old package goes away:

```bash
cd "$(npm root -g)"                 # or your project's node_modules
cp -a vant/models ./models          # 0.8.4 ships as "vant"; 0.8.5+ ship as "vant-os"
npm i vant-os@latest                # or -g
vant init                           # writes config.ini, .env, .gitignore and the operator grant
vant migrate --status               # should report the legacy import pending
vant migrate --apply                # or let `vant start` run it
```

`vant init` writes `config.ini`, a `0600` `.env` with generated `VANT_TOKEN_SECRET`, `VANT_STORAGE_KEY` and `VANT_AUDIT_HEAD_SECRET` keys, `.gitignore` and the operator grant, leaves the existing plaintext encryption posture unchanged, and gives `vant doctor` the secret files it checks for.

What the import does with that tree:

| Content | Result |
|---|---|
| flat `models/public/*.md` (the corpus) | imported into `models/public/<brain>/` |
| flat `models/private/*.md` | imported into `models/private/<brain>/` |
| `models/v<version>/` (identity.yaml, category dirs) | **left where it is, not imported** |
| `models/latent/`, `models/backup/` | left where they are |

The layout import only knows the flat shape, so the `models/v<version>/` tree stays on disk and
is **not visible through the brain**  -  `vant onboard read learnings/notes` answers "File not
found". Both surfaces name it so you are not left guessing:

```text
  ⚠  OLD BRAIN DIRECTORIES THE IMPORT CANNOT READ:
     - models/v0.5.0 (5 files)
```

Copy what you need into `models/private/<brain>/` by hand (any `.md` there is read as brain
content), then remove the directory. `vant start` prints the same list under its migration
banner. When a brain already has content on either the public or private side, `vant start` does not seed a starter brain over it and names the side that holds the content.

If `vant migrate --apply` refuses with `STORAGE_BRAIN_PLAINTEXT_MIGRATION_REQUIRED`, the brain
holds files written before encryption was on. Seal them first, then retry:

```bash
vant init --encrypt-existing        # calls brain.migrateAtRest() on the tree
vant migrate --apply
```

An in-place reinstall over an already-current install is safe: the brain lives in `./models`,
outside the package, and every file survives byte for byte.

## If a secret was pushed

`vant init` writes a `.gitignore` that keeps `.env` out of the repository, and `vant sync --push`
refuses to publish one. A tree set up before that rule, or a `.env` committed by hand, can still
have published the keys it holds. If `vant sync --status` says a `.env` is tracked, or you ever
saw one on the remote:

1. Stop publishing: `git rm --cached .env` (the local file stays).
2. Rotate the three values it holds. Replace each with a fresh 32-byte key in `.env`:
   `VANT_TOKEN_SECRET`, `VANT_STORAGE_KEY`, `VANT_AUDIT_HEAD_SECRET`. Rotating
   `VANT_TOKEN_SECRET` invalidates issued tokens; rotating `VANT_STORAGE_KEY` makes files sealed
   with the old key unreadable, so re-seal first if you need them
   (`vant init --encrypt-existing` after the new key is in place). Rotating
   `VANT_AUDIT_HEAD_SECRET` makes existing audit anchors unverifiable; the next `vant qc` or
   `vant horcrux anchor` re-anchors the tree.
3. Also rotate `GITHUB_TOKEN` if it was in that file, and remove the old history from the remote
   if the repo is public (`git filter-repo`, then force-push; see `docs/security/history-paths`).

There is no migration for this: the values are credentials, and a rewrite cannot un-publish them.

## Going back to an older release

`docs/operations/downgrade` covers the layout gate a newer tree triggers. Releases before the
layout system (0.8.4 and earlier) carry no gate: measured on 0.8.4 against a current tree, the
old binary exits 0, prints `Ready!`, reads only its own package's `models/`, and changes
nothing. Your brain is untouched but invisible  -  that release has no idea `./models` exists.

## Docker installs

Pull the new image and start it as usual. The default container command is `node bin/vant.js all`, which does not run the layout migration. On a mounted `models/` volume from an older release, run the migration once inside the container:

```bash
docker exec vant node bin/vant.js migrate --status
docker exec vant node bin/vant.js migrate --dry-run
docker exec vant node bin/vant.js migrate --apply
```

The migration uses the same snapshot and verification guarantees as a local run. Nothing about your volume layout needs to change by hand. Deployment details, ports, and the image env contract are in the [Deploy guide](/vant/getting-started/deploy) and the repo's `DEPLOY.md`.

## Troubleshooting

- **The import says a step is pending forever.** Run `vant migrate --apply` to apply it, then `vant migrate --status`. If verification failed, the marker was withheld on purpose: your content was moved, the layout was not marked done, and the next run retries. Inspect `models/public/<brain>/` and `models/private/<brain>/` if it keeps failing.
- **The brain got the wrong name.** Re-run is a no-op on a settled tree, so choose the name during the first import: `vant migrate --apply --brain-name <name>`.
- **Something looks stale.** `vant migrate --dry-run` is always safe and shows exactly what the detection sees, with per-step evidence.

---

## Related

- [The Brain](/vant/memory/brain) - the brain volumes migration arranges
- [State Spine](/vant/memory/state-spine) - the spine the layout registry reads
- [CLI](/vant/reference/cli) - the full `vant migrate` reference
- [Quick Start](/vant/getting-started/quick-start) - the setup path that runs migration automatically
