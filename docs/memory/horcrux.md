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

Horcrux takes the gathered brain state and embeds it into an SVG using steganography. The result is one portable file that carries the brain, and any Vant install can restore it on a plaintext tree. On an at-rest encrypted install the stone carries the brain records sealed as `vant-enc:v1:`, so the target install needs the same `VANT_STORAGE_KEY` to open them. Every stone is encrypted with AES-256-GCM under its password: a `.svg` path hides the payload in the carrier image, and any other suffix writes an encrypted JSON stone wrapped in a `vant-horcrux-encrypted` envelope. Legacy plaintext JSON stones from earlier releases stay readable. Nothing about the brain is readable without the password. The file is written with mode `0600`.

## Create one

From the CLI, embedding the current brain into an image:

```bash
vant horcrux create [path] [password]
```

The command gathers brain state and writes the stone: a `.svg` path encrypts the payload and embeds it into the carrier image; any other suffix writes an encrypted JSON stone (`vant-horcrux-encrypted`, AES-256-GCM) under the same password. Output lands as a file you can copy, commit, or attach. Without a path it writes `models/public/<currentBrain>/boot/<currentBrain>-horcrux.svg` under the current project directory; pass an explicit path such as `./brain.svg` when your brain lives elsewhere. To use the self-describing `<agent>-p_<password>.svg` boot convention, pass that filename explicitly: pathless `restore` and `inspect`, and `refresh`, discover only `<agent>-p_*.svg` files inside a `boot/` directory. The default `vant-horcrux.svg` name is not discovered by them.

**Re-seal with `refresh`; `create` refuses to replace a stone that already exists.** The existing target may be the only copy of a brain, so the refusal names `refresh`, and `--force` (or `--overwrite`) is the deliberate override for a true re-mint. A new path is always allowed, with or without a live brain and with or without another stone on disk: it writes a new file, and a fresh install has no brain yet. The overwrite verdict still names any discovered stone, so an operator can choose `refresh` on it.

The path you give is honoured as typed, so a backup can land on a mounted drive, under `$HOME`, or in `/tmp`: the CLI tells the library this destination is the operator's own (`trustedOutputPath`). What still refuses, by name, is `..` traversal, an unexpanded `~`, `$HOME` or `$USER`, a Windows absolute path, malformed percent-encoding, a null byte and the system directories (`/etc`, `/usr`, `/bin`, `/sbin`, `/boot`, `/dev`, `/sys`, `/proc`, `/lib`, `/lib64`). Callers of the library API (`transform.toHorcrux(path)` without that flag) keep the full VAF path wall, because a library path may come from data rather than from the operator.

## Payload scope (which brains go in)

A stone is a brain backup. In a tree that holds more than one brain, `create` will not guess which ones you meant:

```bash
vant horcrux create brain.svg pw --brains vant        # seal these brains
vant horcrux create install.svg pw --brains all       # seal the whole install
```

With no `--brains` in a multi-brain tree the command refuses and names the brains it found, because the old behaviour (sweep every brain) minted a full-install archive wearing a brain backup's name, and a restore then wrote every unrelated project back. In a tree with exactly one brain the command proceeds and says so. `--brains all` and `--brains *` are the explicit full-install opt-in; a name list is trimmed and de-duplicated; an empty value is still a caller error.

`vant transform gather|full|backup` keep their documented full sweep: those verbs are install-wide by design, and `--brains` narrows them when you want that. `vant snapshot` defaults to one brain, the active brain or the one named by `--brain`, and `--brains all` captures every brain. `vant transform horcrux` mints a stone, so it takes the same explicit scope as `create`.

## A stone is a memory, not a keyring

The `p_` convention makes a stone's password public metadata, which is right for a stone that lives in a public repo, and only stays right while the boundary is explicit. So the plaintext is scanned before it is sealed. A brain that carries a live credential refuses to mint:

```bash
vant horcrux create brain.svg pw --brains vant
# refusing to seal a credential: 1 record(s) match a live token shape
# (first: github-token at brainStorage.brains.vant.files[3].content)
```

The refusal names the record and the shape and never echoes the secret. `--allow-secrets` is the deliberate override, for a private stone where you mean it. The scan covers private key blocks, AWS access keys, GitHub, Slack, Google, npm and provider keys, and bearer tokens. A PEM header held as a source constant is not a key, and prose about tokens is not a leak, so neither refuses a mint.

The same rule for anyone publishing a stone: the README states the password, the rule states that no credential is inside, and the seal-time scan is what makes that claim checkable rather than aspirational.

## The drill (has this stone ever been restored?)

Minting is not continuity. `create` proves a file was written; it proves nothing about whether that file restores into a working brain, and a stone that has never been restored is a hope. `vant horcrux drill` runs the rehearsal:

```bash
vant horcrux drill --brain vant          # mint a throwaway stone, restore it, compare
vant horcrux drill horcrux/stone-p_pw.svg   # drill THIS stone
```

Six steps, each reported, and the receipt names the one that broke:

| Step | What it proves |
|------|----------------|
| `source` | the brain holds files (an empty brain is a refusal, not a pass) |
| `mint` | the stone was written, and the credential scan did not refuse it |
| `verify` | carrier digest, plaintext digest and brain count all agree |
| `compare` | the stone holds exactly the files the brain holds, byte for byte |
| `restore` | a child process restores it, and the restore is `complete` |
| `landed` | the restored brain holds exactly what the stone held |

Exit 0 on a pass, 1 on any break. `--json` prints the receipt for a host repo's CI, `--keep` keeps the scratch stone and brain, and `--allow-secrets` is the deliberate override for a brain that carries a credential.

**The drill never touches your brain.** The restore runs in a child against a throwaway brain and lands only the brain files: no mode, no stack, no `currentBrain`, no islands, no agents. That is `transform.restore(data, { rehearsal: true, targetBrain })`, and it is a deliberate contract: a rehearsal that adopted a stack and moved the live pointer would be a restore wearing a rehearsal's name.

## Drift (is this stone describing this tree?)

A stone is point-in-time, so it records the state it describes: `repo`, `commit`, `branch` and `version`. `vant horcrux drift` compares that to the tree reading it:

```bash
VANT_BRAIN_PASSWORD=pw vant horcrux drift brain.svg
VANT_BRAIN_PASSWORD=pw vant horcrux drift brain.svg --max-behind 5 --json
```

`drift` needs the stone password. Set `VANT_BRAIN_PASSWORD` when the filename does not carry `p_<password>` inside a `boot/` directory; without it the verdict is `unreadable` (exit 2).

| Verdict | Meaning | Exit |
|---|---|---|
| `current` | same repo, same commit, same version | 0 |
| `drifted` | commits behind, a version bump without a re-seal, or both | 1 |
| `foreign` | the stone describes a different repo | 2 |
| `unclaimed` | minted before the state was recorded, nothing to compare | 2 |
| `unreadable` | not a stone, wrong password, or absent | 2 |
| `unknown` | the stone and this tree share no comparable git state or version | 2 |

`--max-behind N` is the operator's tolerance; the default is 0, so a stone must be at HEAD. A version bump always fails, because that is the case where a release shipped without a re-seal. A stone with no recorded state never reads as a pass: `unclaimed` is its own answer. Neither is `unknown`, which is what the gate says when it is run outside a checkout: nothing to compare is not the same as a match, and the crashtest pack found the difference by running the gate where git had nothing to say.

A host repo can gate on it directly. The receipt and the tree cannot disagree:

```yaml
- run: vant horcrux drift horcrux/stone-p_pw.svg
```

Run `node bin/vant.js horcrux drift horcrux/stone-p_pw.svg` from a Vant checkout when `vant` is not on PATH. The remote URL is recorded with any credential stripped, so a token in `origin` never enters a stone.

## Refresh (keep it current)

A horcrux is a point-in-time snapshot; the live brain drifts from it every session. Regenerate the discovered boot horcrux IN PLACE with fresh state:

```bash
vant horcrux refresh
```

`refresh` tries the positional argument (deprecated on the CLI), then `VANT_BRAIN_PASSWORD`, then `lib/secret.js`, then the boot-convention `p_<password>` filename. It discovers the first `<agent>-p_*.svg` boot stone by scanning the current project's `models/public/<brain>/boot/` directories, active brain first. A stone with another name is not discovered: create it with a `p_<password>` boot name if you want `refresh` and pathless restore to find it. Run this after meaningful brain changes if you rely on horcrux restore for disaster recovery.

`refresh` re-gathers the live brain, so it carries the same payload-scope law as `create`: an unscoped refresh in a multi-brain tree refuses, `--brains <names>` scopes it, and `--brains all` re-seals the whole install. It runs the seal-time credential scan too, so a token that landed in the brain since the last seal is caught at the next refresh.

## Restore

To restore a stone you created or fetched:

```bash
vant horcrux restore [path] [password]
```

An npm-installed package ships no boot stone: `node_modules/vant-os/models/public/vant/boot/` holds only `README.md`. Create your own with `vant horcrux create`, or fetch a stone from a checkout or backup, then pass its path to `restore` (a checkout uses `models/public/vant/boot/`).

Without a path it scans the brain stack's boot dirs for `<agent>-p_*.svg`. It resolves the password from the sources below, extracts the payload, and restores the brain state. Validation runs before anything is written; a corrupt or wrong-password carrier refuses cleanly. On an at-rest encrypted install the payload holds `vant-enc:v1:` records sealed with that install's `VANT_STORAGE_KEY`; a target with a different key (or no key) refuses those files and reports a partial restore. Keep the storage key with the stone, or restore on the install that minted it.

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

Prints the format, version, timestamp and a contents preview (brain count, roster, islands, corpus, config). An encrypted stone needs its password (resolution above); a legacy plaintext JSON stone needs none.

## Verify a stone

`inspect` proves the carrier decodes. `verify <stone>` proves the brain inside is the brain that was captured:

```bash
vant horcrux verify models/public/<brain>/boot/<agent>-p_<pw>.svg
```

If the stone filename does not carry the boot-convention password and it is not inside a `boot/` directory, set `VANT_BRAIN_PASSWORD` first. `verify` prints the carrier digest, the plaintext brain digest, the brain and file counts, then grades them against the claim the stone recorded at create:

```text
✅ Stone verified: the plaintext brain matches the claim recorded at create.
   carrier:  sha256:<the file's bytes>
   content:  sha256:<the plaintext brain>  (claimed <recorded digest>)
   brains:   1 (claimed 1)
   files:    6
   minted:   2026-12-30T23:28:44.660Z
```

The carrier digest is the sha256 of the file's bytes. The content digest hashes one `<brain>|<path>|<sha256>` line per held record, sorted, so a rewritten carrier and a changed brain fail differently.

Exit codes: `0` verified, `1` mismatch or unreadable, `2` no claim recorded (a stone minted before the claim existed - the digests are reported, but there is nothing to compare them with, which is not a pass). Re-seal such a stone with `vant horcrux refresh` to attach the claim.

An unclaimed stone prints the recomputed carrier and content digests without the `(claimed ...)` values. The content digest is the one that says the memory moved.

`vant horcrux verify` with no argument is a different check - it compares the *current* brain to its last anchor, not a stone to its claim. Exit `0` when the root matches, `1` on divergence, `2` when no anchor exists yet; `vant horcrux anchor [cause]` records or updates the anchor.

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

`--image` takes a URL or a local path. On boot the stego layer decodes the payload and restores the brain tree, shared state, and gathered non-secret config it carries. On an at-rest encrypted install the carried brain files stay sealed, so the boot target also needs the same `VANT_STORAGE_KEY`. Tokens are not embedded; set them separately as environment values. Encryption is AES-256-GCM. Remote URLs must use HTTPS. The host check blocks loopback, private-network, link-local/metadata and `.local`/`.internal` names, so a hostile image cannot point the boot at a local service.

Use cases: transient deployments that start from nothing but an image URL, disaster recovery from an old profile picture, provider migration between forges, and zero-config starts for fresh agent hardware.

## The canvas aside

Stones ship as SVG. The visual wrapper is generated natively: `toHorcrux` uses a template when one exists at `models/public/boot/horcrux-template.svg`, and otherwise [Canvas](/vant/reference/canvas) renders the aside - the patterned background the payload hides inside. The image is the carrier; the brain is the cargo.

## When to use one

- Cold backups that survive even if the repo is gone.
- Moving a brain between machines without git access (bring the same `VANT_STORAGE_KEY` if the source install is encrypted).
- Handing a brain to a successor agent as a single artifact.

The underlying hide-in-plain-sight mechanism is [stego](/vant/memory/stego), which covers the standalone PNG recovery path; the boot-time stones above are the SVG side of the same idea.

## Related

- [Stego](/vant/memory/stego) - the steganography mechanism under the stones
- [Boot](/vant/essential/boot) - how a restored stone wakes and reads itself
- [Memory](/vant/memory/) - the section overview
