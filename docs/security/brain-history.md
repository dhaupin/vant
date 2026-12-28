---
version: 0.8.6
permalink: /security/brain-history
layout: default
title: Signed Brain History
nav_order: 143
description: A second write gate between git and the runtime - verify commits touching models/ are signed by pinned SSH allowed signers.
---

# Signed brain history

The known-gaps row "repository permissions are brain permissions" names a limit: the brain is markdown in the repository, so anyone who can push to the repository can rewrite memory without passing the runtime gates. Branch protection is one control. `lib/brain-history.js` adds an opt-in second write gate between git and the runtime: before the runtime starts, it verifies that commits touching `models/` carry a git signature from a signer pinned in an SSH `allowed_signers` file.

The gate is off by default. An install that sets no environment variable keeps today's behavior and never runs git.

## Enable the gate

Create an SSH allowed signers file with one line per trusted signer:

```text
you@example.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA...
```

Configure Git to sign commits with that SSH key:

```bash
git config gpg.format ssh
git config user.signingkey ~/.ssh/id_ed25519.pub
git config commit.gpgsign true
```

Pin it and turn on the strict boot gate:

```bash
export VANT_BRAIN_TRUSTED_SIGNERS=/secure/allowed_signers
export VANT_BRAIN_HISTORY_REQUIRED=1
```

Run `vant doctor --security` to see the `brain-history` row before you turn on strict mode. The doctor row is `ok` when every commit touching `models/` in range is signed by a pinned signer, `warn` when signers are unconfigured and strict mode is off, and `fail` when verification fails, strict mode is on without signers, or the environment is malformed.

## What the gate verifies

| Variable | Meaning |
|----------|---------|
| `VANT_BRAIN_HISTORY_REQUIRED` | `1` or `true` refuses boot when history is unverified; `0`, `false` or unset keeps the gate off; any other value fails closed. |
| `VANT_BRAIN_TRUSTED_SIGNERS` | Path to a regular, non-symlink SSH `allowed_signers` file (public keys, no secrets). Unset means unconfigured; strict mode then refuses boot. |
| `VANT_BRAIN_HISTORY_BASE` | Optional single git revision. When set, only `BASE..HEAD` is verified. Without it, every commit reachable from `HEAD` that touches `models/` is verified. |

The module lists commits touching `models/` and runs `git verify-commit` for each one with explicit `gpg.format=ssh`, `gpg.ssh.program=ssh-keygen` and `gpg.ssh.allowedSignersFile=<path>` overrides. It does not trust repository configuration to choose the signature format, program or allowed signers file. Every failure refuses the run: an unsigned commit, a signature from a key not in the allowed signers file, a bad signature, a missing or symlinked signers file, a malformed variable, a ref that starts with `-`, or a git error.

Merge commits touching `models/` are verified like any other commit. The number of commits verified per run is bounded at 500; a longer history fails closed instead of checking a prefix. Narrow the range with `VANT_BRAIN_HISTORY_BASE` to fit the cap.

Both boot doors apply the strict gate before state moves: `lib/vant.js` `init()` (programmatic runtime) and `lib/boot.js` `init()` (layer boot used by the API and MCP doors). A refusal throws a typed `CONFIG_INVALID` error. `vant doctor --security` uses the same verifier and reports the same verdict.

## Library use

```js
const history = require('vant/lib/brain-history');

const report = history.verifyBrainHistory({
  repo: process.cwd(),
  signers: '/secure/allowed_signers',
  base: 'v1.0.0' // optional
});
if (!report.ok) console.error(report.error || report.failures);
```

`verifyBrainHistory()` never throws for a verification failure; it returns `{ ok, verified, configured, required, repo, base, models, checked, signed, failures, error }`. `assertBrainHistoryRequired()` is the boot gate: it returns immediately when the gate is off and throws a typed refusal when it is on and history is unverified.

## What this does not do

- **It does not stop a push.** The gate refuses the runtime over bad history; branch protection and repository permissions still control who can push.
- **It does not verify commits outside the checked range.** With `VANT_BRAIN_HISTORY_BASE` set, commits before the base are assumed trusted. Without a base, history above 500 commits touching `models/` fails closed instead of silently skipping the tail.
- **It does not verify commits touching other paths.** Only `models/` is the brain write surface covered by this gate.
- **It relies on the signer's SSH key.** A compromised trusted key can sign bad history. Rotate the key by removing it from the allowed signers file and re-verifying.
- **It uses SSH signatures only.** Ancient GPG-signed commits must be re-signed (or excluded by a base) to pass.
- **It does not replace the runtime gates.** Sandbox capabilities, audit chain and brain locks still apply after boot.

The pins are in `tests/known-gap-brain-history.test.js` and `tests/doctor-security.test.js`.
