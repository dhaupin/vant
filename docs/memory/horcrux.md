---
version: 0.8.6
permalink: /memory/horcrux
layout: default
title: Horcrux
nav_order: 25
description: Embed a whole brain in an image, encrypted. Transport memory as a file, restore it anywhere.
---

# Horcrux

> A whole brain, hidden in an image, encrypted with a password.

Horcrux takes the gathered brain state and embeds it into an SVG using steganography; the library falls back to a JSON carrier when the output path is not `.svg`. The result is one portable file that carries the brain. Any Vant install can restore it. Nothing about the content is visible without the password.

## Create one

From the CLI, embedding the current brain into an image:

```bash
vant horcrux create [path] [password]
```

The command gathers brain state, encrypts it, and embeds the payload into the carrier image. Output lands as a file you can copy, commit, or attach. Without a path it writes `models/public/<currentBrain>/boot/<currentBrain>-horcrux.svg`. To use the self-describing `<agent>-p_<password>.svg` boot convention, pass that filename explicitly.

**Re-seal with `refresh`; `create` refuses to replace a stone that already exists.** The existing target may be the only copy of a brain, so the refusal names `refresh`, and `--force` (or `--overwrite`) is the deliberate override for a true re-mint. A new path is always allowed, with or without a live brain and with or without another stone on disk: it writes a new file, and a fresh install has no brain yet. The verdict still reports the discovered stone, so an operator can choose `refresh` on it.

The path you give is honoured as typed, so a backup can land on a mounted drive, under `$HOME`, or in `/tmp`: the CLI tells the library this destination is the operator's own (`trustedOutputPath`). What still refuses, by name, is `..` traversal, an unexpanded `~`/`$HOME`, a null byte and the system directories (`/etc`, `/usr`, `/bin`, `/sbin`, `/boot`, `/dev`, `/sys`, `/proc`, `/lib`). Callers of the library API (`transform.toHorcrux(path)` without that flag) keep the full VAF path wall, because a library path may come from data rather than from the operator.

## Payload scope (which brains go in)

A stone is a brain backup. In a tree that holds more than one brain, `create` will not guess which ones you meant:

```bash
vant horcrux create brain.svg pw --brains vant        # seal these brains
vant horcrux create install.svg pw --brains all       # seal the whole install
```

With no `--brains` in a multi-brain tree the command refuses and names the brains it found, because the old behaviour (sweep every brain) minted a full-install archive wearing a brain backup's name, and a restore then wrote every unrelated project back. In a tree with exactly one brain the command proceeds and says so. `--brains all` and `--brains *` are the explicit full-install opt-in; a name list is trimmed and de-duplicated; an empty value is still a caller error.

`vant snapshot` and `vant transform gather|full|backup` keep their documented full sweep: those verbs are install-wide by design, and `--brains` narrows them when you want that. `vant transform horcrux` mints a stone, so it takes the same explicit scope as `create`.

## Refresh (keep it current)

A horcrux is a point-in-time snapshot; the live brain drifts from it every session. Regenerate the discovered boot horcrux IN PLACE with fresh state:

```bash
vant horcrux refresh
```

`refresh` tries the positional argument (deprecated on the CLI), then `VANT_BRAIN_PASSWORD`, then `lib/secret.js`, then the boot-convention `p_<password>` filename. Run this after meaningful brain changes if you rely on horcrux restore for disaster recovery.

## Restore

On a fresh install:

```bash
vant horcrux restore [path] [password]
```

Without a path it scans the brain stack's boot dirs for `<agent>-p_*.svg`. It resolves the password from the sources below, extracts the payload, and restores the brain state. Validation runs before anything is written; a corrupt or wrong-password carrier refuses cleanly.

### Password resolution (v0.8.6)

`vant horcrux restore` and `vant horcrux inspect` try these sources in order:

1. **Positional argument** (deprecated on the CLI - it is readable in `ps` and shell history)
2. **`p_<password>` in the filename - boot convention, on by default.** A stone named `<agent>-p_<pw>.svg` inside a `boot/` directory resolves its password automatically. `VANT_ALLOW_FILENAME_PW=false` turns the filename off; `VANT_ALLOW_FILENAME_PW=true` trusts any `p_`-named path. Other non-boot `p_` names refuse without one of those settings. Separator-containing passwords round-trip fine: the parser takes everything after `p_` up to the reserved `-b_` token as the password (issue #218).
3. **`VANT_BRAIN_PASSWORD`** environment variable, read through `lib/secret.js`
4. **Interactive prompt** through `lib/secret.js` when stdin is a TTY

`vant horcrux create` resolves a password from the positional argument, `VANT_BRAIN_PASSWORD`, or an interactive prompt. `refresh` tries the positional argument, `VANT_BRAIN_PASSWORD`, `lib/secret.js`, then the boot-convention filename.

## Inspect

Check a carrier without extracting:

```bash
vant horcrux inspect [path] [password]
```

Reports whether the file holds a valid horcrux payload and which formats it contains.

## Verify a stone

`inspect` proves the carrier decodes. `verify <stone>` proves the brain inside is
the brain that was captured:

```bash
vant horcrux verify models/public/vant/boot/axolotl-p_axolotl2026.svg
```

It prints two digests and a count, then grades them against the claim the stone
recorded at create:

```text
carrier:  sha256:<the file's bytes>          what a README pins
content:  sha256:<the plaintext brain>       one line per file: <brain>|<path>|<sha256>
brains:   1                                  how many brains the stone holds
```

Exit codes: `0` verified, `1` mismatch or unreadable, `2` no claim recorded (a
stone minted before the claim existed - the digests are reported, but there is
nothing to compare them with, which is not a pass). Re-seal such a stone with
`vant horcrux refresh` to attach the claim.

A carrier digest alone cannot tell you *which* claim broke: a re-encoded carrier
with a different payload and a single flipped pixel both hash differently. The
content digest is the one that says the memory moved.

`vant horcrux verify` with no argument is a different check - it compares the
*current* brain to its last anchor, not a stone to its claim.

## Programmatic use

```javascript
const transform = require('./lib/transform');
// Write the current brain to an SVG horcrux
await transform.toHorcrux('brain.svg', { password: 'passphrase' });
```

And the restore side:

```javascript
// fromHorcrux reads + validates the carrier and restores the brain
const result = await transform.fromHorcrux('brain.svg', { password: 'passphrase' });
```

(`transform.restore(data)` is the lower-level half that takes already-parsed horcrux data; `fromHorcrux` is the file-level entry.)

## Zero-config boot from an image

Boot from zero local state - no config file, no .env scaffolding - by pointing the boot sequence at a horcrux image:

```bash
vant boot --image https://example.com/horcrux.svg --decrypt <password>
```

`--image` takes a URL or a local path. On boot the stego layer decodes the payload and restores the brain tree, shared state, and gathered non-secret config it carries. Tokens are not embedded; set them separately as environment values. Encryption is AES-256-GCM. Remote URLs require HTTPS and the check blocks localhost, 127.x, 10.x and 192.168.x, so a hostile image cannot point the boot at a local service.

Use cases: transient deployments that start from nothing but an image URL, disaster recovery from an old profile picture, provider migration between forges, and zero-config starts for fresh agent hardware.

## The canvas aside

Stones ship as SVG. The visual wrapper is generated natively: `toHorcrux` uses a template when one exists at `models/public/boot/horcrux-template.svg`, and otherwise [Canvas](/vant/reference/canvas) renders the aside - the patterned background the payload hides inside. The image is the carrier; the brain is the cargo.

## When to use one

- Cold backups that survive even if the repo is gone.
- Moving a brain between machines without git access.
- Handing a brain to a successor agent as a single artifact.

The underlying hide-in-plain-sight mechanism is [stego](/vant/memory/stego), which covers the standalone PNG recovery path; the boot-time stones above are the SVG side of the same idea.

## Related

- [Stego](/vant/memory/stego) - the steganography mechanism under the stones
- [Boot](/vant/essential/boot) - how a restored stone wakes and reads itself
- [Memory](/vant/memory/) - the section overview
