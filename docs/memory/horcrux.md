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

Horcrux takes the gathered brain state and embeds it into an SVG or PNG using steganography. The result is one portable file that carries the brain. Any Vant install can restore it. Nothing about the content is visible without the password.

## Create one

From the CLI, embedding the current brain into an image:

```bash
vant horcrux create <path> <password>
```

The command gathers brain state, encrypts it, and embeds the payload into the carrier image. Output lands as a file you can copy, commit, or attach. Without a path it defaults to `models/public/<currentBrain>/boot/<brain>-p_<password>.svg`, the naming convention boot-time discovery scans for.

**Re-seal with `refresh`; `create` refuses to replace a stone that already exists.** The existing target may be the only copy of a brain, so the refusal names `refresh`, and `--force` (or `--overwrite`) is the deliberate override for a true re-mint. A new path is always allowed, with or without a live brain and with or without another stone on disk: it writes a new file, and a fresh install has no brain yet. The verdict still reports the discovered stone, so an operator can choose `refresh` on it.

The path you give is honoured as typed, so a backup can land on a mounted drive, under `$HOME`, or in `/tmp`: the CLI tells the library this destination is the operator's own (`trustedOutputPath`). What still refuses, by name, is `..` traversal, an unexpanded `~`/`$HOME`, a null byte and the system directories (`/etc`, `/usr`, `/bin`, `/sbin`, `/boot`, `/dev`, `/sys`, `/proc`, `/lib`). Callers of the library API (`transform.toHorcrux(path)` without that flag) keep the full VAF path wall, because a library path may come from data rather than from the operator.

## Refresh (keep it current)

A horcrux is a point-in-time snapshot; the live brain drifts from it every session. Regenerate the discovered boot horcrux IN PLACE with fresh state:

```bash
vant horcrux refresh
```

The password resolves the same way as restore: arg (deprecated on the CLI), then `VANT_BRAIN_PASSWORD` env, then the secret store, then the `p_<password>` filename (the boot-convention rule below - refresh's target IS a boot file). Run this after meaningful brain changes if you rely on horcrux restore for disaster recovery.

## Restore

On a fresh install:

```bash
vant horcrux restore [path] [password]
```

Without a path it scans the brain stack's boot dirs for `<agent>-p_*.svg`. Prompts for the password if not given, extracts the payload, and restores the brain state. Validation runs before anything is written; a corrupt or wrong-password carrier refuses cleanly.

### Password resolution order (v0.8.6)

1. positional arg (deprecated on the CLI - it is readable in `ps`)
2. `VANT_BRAIN_PASSWORD` env var
3. the secret store (`lib/secret.js`)
4. **`p_<password>` in the filename - BOOT CONVENTION, by default** (pass 290, issue #223): a stone named `<agent>-p_<pw>.svg` inside a `boot/` directory resolves its password automatically - that is the documented self-describing-stone flow, and the help chain above tells the truth end to end again. The rules around it stay deliberate:

   - `VANT_ALLOW_FILENAME_PW=false` turns the filename off entirely (explicit opt-OUT, for the security-minded - a filename is still world-readable metadata: anyone who can list the boot dir gets the brain password, so run with the env if your threat model demands it). - `VANT_ALLOW_FILENAME_PW=true` keeps the legacy behavior of trusting ANY p_-named path, boot dir or not. - Other (non-boot-convention) p_-named files still refuse without one of the two env states - the pass-246 posture stays for them.

   Separator-containing passwords round-trip fine: the parser treats everything after `p_` up to the reserved `-b_` token as the password (issue #218).

## Inspect

Check a carrier without extracting:

```bash
vant horcrux inspect [path] [password]
```

Reports whether the file holds a valid horcrux payload and which formats it contains.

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

(`transform.restore(data)` is the lower-level half that takes already- parsed horcrux data; `fromHorcrux` is the file-level entry.)

## Zero-config boot from an image

Boot from zero local state - no config file, no .env scaffolding - by pointing the boot sequence at a horcrux image:

```bash
vant boot --image https://example.com/horcrux.png --decrypt <password>
```

`--image` takes a URL or a local path. On boot the stego layer decodes the payload, the embedded manifest (URLs only - never tokens) configures the provider, tokens are set separately as environment values, and the session resumes from the restored brain. The manifest is generated by `stego.generateManifest` in `lib/stego.js` (provider, primary and secondary URLs, branch); encryption is AES-256-GCM and remote URLs are validated, so a hostile image cannot point the boot at localhost.

Use cases: transient deployments that start from nothing but an image URL, disaster recovery from an old profile picture, provider migration between forges, and zero-config starts for fresh agent hardware.

## The canvas aside

Stones ship as SVG. The visual wrapper is generated natively: `toHorcrux` uses a template when one exists at `models/public/boot/horcrux-template.svg`, and otherwise [Canvas](/vant/reference/canvas) renders the aside - the patterned background the payload hides inside. The image is the carrier; the brain is the cargo.

## When to use one

- Cold backups that survive even if the repo is gone.
- Moving a brain between machines without git access.
- Handing a brain to a successor agent as a single artifact.

The underlying hide-in-plain-sight mechanism is [stego](/vant/memory/stego), which covers the standalone PNG recovery path; the boot-time stones above are the SVG side of the same idea.

## Related

- [Stego](/vant/memory/stego) - the standmedia mechanism under the stones
- [Boot](/vant/essential/boot) - how a restored stone wakes and reads itself
- [Memory](/vant/memory/) - the section overview
