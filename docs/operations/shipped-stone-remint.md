---
version: 0.8.6
permalink: /operations/shipped-stone-remint
layout: default
title: Shipped Stone Re-Mint
nav_order: 141
description: The re-mint recipe for the boot stones - what a shipped stone currently carries, what a new stone must not contain, how to prove it with the shipped-secret census, and what the exposed relay gate key does and does not let a stranger do.
---

# Shipped Stone Re-Mint

> **Owner runbook. Written 2026-12-31, deliberately NOT executed.** The boot stones are shipped artifacts; re-minting them changes what a fresh agent inherits and invalidates a deployment's relay pairings, so the decision and the run belong to the owner. This page is the recipe and the receipt.

## What a shipped stone carries today

Measured on a `npm pack` install, not on the checkout (`node scripts/shipped-secret-census.js`, baseline in `labs/shipped-secrets-baseline.json`):

| Stone | Size | Payload | Credentials inside |
|---|---|---|---|
| `models/public/vant/boot/axolotl-p_axolotl-os-2026.svg` | 3,481,762 B | 18 brains / 993 files | `relay.gateKey` (64 hex) in `axolotl` and `pairing-ride-pilot`, the SAME value |
| `models/public/vant/boot/axolotl-p_axolotl2026.svg` | 1,520,262 B | 20 brains / 258 files | five agent PRIVATE keys (`mesh-coord`, `mesh-coordinator`, `ring-host`, `wire-member-a` x2), 26 universe seeds |

Seven baseline rows, and the class each one belongs to:

| Row | Class | What a new stone must not contain |
|---|---|---|
| `…axolotl-os-2026.svg:filename-password` | convention | a password in the filename, if the owner chooses the constant-label form (below) |
| `…axolotl-os-2026.svg:stone-gatekey` | credential | `config.json` with a `relay.gateKey` (or any `relay.*` secret) |
| `…axolotl-os-2026.svg:stone-seed` | material | `state/universe-manifests.json` seeds, `config.json.universeSeed` |
| `…axolotl2026.svg:filename-password` | convention | as above |
| `…axolotl2026.svg:stone-privatekey` | credential | `state/agent-keys.json` `keys.*.privateKey` |
| `…axolotl2026.svg:stone-seed` | material | `state/universe-manifests.json` seeds |
| `…axolotl2026.svg:stone-universeseed` | material | `config.json.universeSeed` |

## Blast radius, in plain words (the decision in front of you)

**The relay gate key.** It is a shared secret that proves to a pod that a request came from its relay. Someone holding it can post signed relay envelopes (`hop`, `lost`, `call`) that the pod accepts, and can replay a captured envelope until its freshness window closes. It cannot decrypt anything, read a brain, or sign in as a person or an agent: it is a signing key, not an encryption key. It is the dev tree's key. Whether a deployment ever reused it cannot be shown from the artifact; if none did, it opens nothing live.

**The five agent private keys.** Each is one agent's identity (`mesh-coord`, `mesh-coordinator`, `ring-host`, `wire-member-a`). Someone holding one can sign as that agent wherever that principal is trusted: mesh envelopes, consensus ballots, traveler steps. It cannot read data, and a peer that never enrolled the principal, or that holds a rotated key, refuses it.

**So:** re-minting stops a new install from inheriting them. Rotating replaces them everywhere they are still trusted.

## The scrub (every brain the stone carries, before any mint)

Run this in a **throwaway copy** of the tree, never in the live checkout. A fresh clone has no `vant` command on `PATH` after `npm ci`: the package declares the bin (`package.json:28-30`), but npm does not link the root package into its own `node_modules/.bin`. Use `node bin/vant.js` below (or run `npm link` once).

The shipped stones are multi-brain: the large stone carries 18 brains and the older stone 20 (table above). `vant horcrux restore <stone> <password>` takes the password as its second positional (`bin/horcrux.js:355-361`) and restores every brain in the payload (`lib/transform.js:3099`). It has no brain filter, and the same material is spread across brains: `relay.gateKey` is in `axolotl` and `pairing-ride-pilot`, seeds are in `p4`, and private keys are in `meshid-debug-h2` (`labs/shipped-secrets-baseline.json:20-75`). Scrubbing one `$BRAIN` is not enough; scrub every restored brain, in both `models/private` and `models/public`.

```bash
# 1. A scratch tree, so the operator's models/ is never the thing being edited.
git -C /workspace/project/vant worktree add --detach /workspace/remint-scratch origin/axolotl
cd /workspace/remint-scratch && npm ci

# 2. Land every brain in the stone. The second argument is the PASSWORD, not a brain name.
node bin/vant.js horcrux restore models/public/vant/boot/axolotl-p_axolotl-os-2026.svg axolotl-os-2026

# 3. Delete the three classes of material from EVERY restored brain.
for dir in models/private/* models/public/*; do
  [ -d "$dir" ] || continue
  rm -f  "$dir/state/agent-keys.json"         # agent private keys
  rm -f  "$dir/state/universe-manifests.json" # universe seeds
  if [ -f "$dir/config.json" ]; then
    node -e 'const fs=require("fs"),p=process.argv[1];const j=JSON.parse(fs.readFileSync(p));delete j.universeSeed;if(j.relay){delete j.relay.gateKey;delete j.relay.channelKey;}fs.writeFileSync(p,JSON.stringify(j,null,2));' "$dir/config.json"
  fi
done
```

The `config.json` edit is not a blind `rm`: `relay.channelKey` is the paired rider's binding key and goes with the gate key. Deleting the whole file is also correct if the brain carries no other config the owner wants to keep - inspect it first (`node bin/vant.js config get relay` in that brain).

If a brain must keep its history, `state/genesis.json` and `state/node-registry.json` stay: they carry PUBLIC keys and peer names, which is what the census expects to find in a healthy brain. Private material is the three lines above.

## The mint (same path, same brain list)

Record the brain names in the stone before scrubbing; that comma list is the `--brains` value. `--brains "$BRAIN"` with one name mints a one-brain stone and drops the other 17 or 19 brains. To keep the `npm pack` file list unchanged, write the new stone over the exact existing path and keep the `-p_<password>.svg` filename matching the password. `create` refuses an existing stone unless `--force` is given; use `--force` only on that exact intended path.

```bash
# 4. Mint over the exact existing path. Replace <password> and <brain-list>.
#    Use the other shipped path for the older stone.
node bin/vant.js horcrux create models/public/vant/boot/axolotl-p_axolotl-os-2026.svg '<password>' --brains '<comma-separated-original-brains>' --force
```

Writing a new name (such as `axolotl-horcrux.svg`) adds a file to `npm pack` (measured 949 -> 950 on `344bb1d`) and leaves the old stone packed, so its census rows still reproduce. Removing the old stone first and adding a new one changes the packed path list and makes the old baseline rows `STALE`; count that as a path change, not an unchanged pack list.

Three choices in that line, all the owner's:

- **Filename carries the password (`-p_<pw>.svg`).** This is how a fresh install opens the boot stone with no operator input (`lib/transform.js:2402-2420`); the `filename-password` row stays as an accepted risk. Same path means same password, or the filename no longer decrypts the stone.
- **Constant-label name (`<brain>-horcrux.svg`).** `lib/boot.js:557-565` discovers it, but a fresh install has no password to open it: automatic restore raises `VAF_REQUIRED_FIELD` from `lib/transform.js:2402-2420` unless `VANT_BRAIN_PASSWORD` is set. `verify` also needs `VANT_BRAIN_PASSWORD` (`bin/horcrux.js:944-949`), `refresh` discovers only `-p_*.svg` (`bin/horcrux.js:182-198`), and `scripts/shipped-secret-census.js` returns no rows for a `-horcrux.svg` stone because its regex captures no password (`scripts/shipped-secret-census.js:205-208`). A test stone with `relay.gateKey` under `-horcrux.svg` produced 0 census findings; a `-p_` copy found the key. Do not use this form until those cases are fixed.
- **`refresh` instead of `create`** re-seals the discovered stone in place with the same path and password. It discovers only the first `-p_*.svg` in the active stack and takes no stone path, so with two boot stones it can re-seal the wrong one; add `--brains <list>` or use the explicit `create --force` line above. Use it only after the scrub, or it re-seals the credentials you just removed.

## The proof (per stone, all four must hold)

```bash
# 5a. The stone verifies against its own recorded digest. A -p_ boot stone
#     resolves its password from the filename; a constant-label stone needs the env.
VANT_BRAIN_PASSWORD='<password>' node bin/vant.js horcrux verify models/public/vant/boot/<stone>.svg

# 5b. The payload names the brains and files it carries, and nothing else.
VANT_BRAIN_PASSWORD='<password>' node bin/vant.js horcrux inspect models/public/vant/boot/<stone>.svg

# 5c. The census no longer finds the rows. Run the gate the repo runs.
node scripts/shipped-secret-census.js            # expect the stone's rows gone, exit 1 for STALE
node scripts/shipped-secret-census.js --write    # record the new state AFTER the mint

# 5d. S1 and S6b still assert the OLD rows exist. Update them with the baseline,
#     then run the pins:
node tests/shipped-secrets.test.js
```

`5c` fails as `STALE` only after the old stone path is replaced or removed. If a new name was added and the old stone is still packed, the old rows still reproduce and the census reports 7 known findings with exit 0, not `STALE`. The `--write` is the last step, after the stones are final.

Large files are not clipped: a file over 100,000 characters is gathered as ordered chunks (`lib/transform.js:849-870`) and `_reassembleChunkedFiles` (`lib/transform.js:618`) proves the length and sha256 before restore writes it. Measured on `344bb1d` with a scratch brain and a valid 100,001-byte JSON record: the stone held 3 chunks and restore wrote the file back byte-for-byte (same sha256, valid JSON). The old stones' cut 100,000-byte JSON records are a different case: `lib/transform.js` skips those instead of writing a cut body.

The pins in `tests/shipped-secrets.test.js` do not move by themselves: S1 reads the baseline by name and requires the old gate-key and private-key rows (`tests/shipped-secrets.test.js:68-71`), and S6b requires the decoded stone to carry `stone-gatekey` (`tests/shipped-secrets.test.js:185-187`). Update both with the new baseline before `5d` can pass. Update this page's "today" tables and `models/public/vant/boot/README.md` after the re-mint as well.

The seal-time guard (`lib/transform.js:1802-1803` calls `_sealGuard` before encrypt) refuses a payload that still holds a credential during the mint (step 4), so a mint that skipped the scrub fails there with a typed refusal instead of reaching step 5. **Do not pass `--allow-secrets`** to get past it: that flag exists for the private backup lanes (`lib/backup.js`, `lib/export-bundle.js`, `bin/snapshot.js`), and using it here re-opens exactly the finding this runbook closes.

## What the exposed key actually lets a stranger do

Plain words, each claim measured with the file and line where it is enforced.

**The key.** `relay.gateKey` is the relay's shared secret. The pod reads it at `lib/api.js:1256` and uses it in two places: as the inbound HMAC `secret` of the relay route (`lib/api.js:1907`) and as one of the accepted `sealKeys` (`lib/api.js:1918`), where a valid seal over the ciphertext skips the header law. Outbound, `relaySend(relayUrl, gateKey, payload)` signs with `HMAC-SHA256(gateKey, ct)` (`lib/api.js:1962-1972`). The edge refuses a request without it: `web/relay/functions/api/r/relay.ts:149` reads `EDGE_ENV_KEYS.gateKey`, `:175` answers `E_RELAY_GATE_REQUIRED`, and the event stream does the same at `web/relay/functions/api/r/events.ts:100` and `:117`.

**What a stranger with the package can do, if a relay is deployed with that key:**

1. **Post signed envelopes to that relay as if they were the pod.** The relay verifies the signature with the same key it shares with the pod, so a forged `relay.hop` / `relay.lost` / `relay.call` passes the gate and reaches the pod's dispatch hook (`lib/api.js:1895-1897`).
2. **Read the event stream.** `events.ts:100` gates `GET /api/r/events` on the same secret, so the stranger sees the flow that stream carries.
3. **Burn the relay's replay windows and rate budget.** A valid signature is a valid request: forged traffic costs the operator's quota and can crowd out real rides.
4. **Replay a captured envelope** until its freshness window closes - the signature covers the ciphertext plus a `ts`, so the window is the only bound (`lib/api.js:1972`).

**What they cannot do:**

1. **They cannot reach the pod's tool door.** `/mcp/exec` authenticates with the pod's own credential (`VANT_AUTH_KEY`, a guest token, or a scoped operator seat) - `lib/mcp.js`'s door auth never consults `relay.gateKey`.
2. **They cannot decrypt anything else.** The gate key signs envelopes; it is not a storage key. Brain files sealed at rest use `VANT_STORAGE_KEY`, and the stone itself is opened by the password in its own filename, not by this key.
3. **They cannot sign as an agent principal** - that is the OTHER stone's exposure (the five private keys), not this key's.
4. **They cannot write to a brain** through the relay: the hop is a bounded forward (`_dispatchHop` guards path length, control characters and origin), not a storage door.

The agent private keys in the older stone are the sharper half: a private key is an identity. A stranger holding `mesh-coordinator`'s key can sign a consensus ballot that verifies at any peer that pinned that public key (`lib/agent-keys.js`, `lib/record-alg.js`). Rotation of those keys is a mesh re-enrolment, not a config edit - which is why it is the owner's call.

## The first-run paths disagreed (fixed: `#957`, `98cd919a`)

Measured on the same fresh install of `vant-os-0.8.6.tgz`:

| Command | What it does |
|---|---|
| `vant start` | seeds a starter brain (`bin/start.js:268` -> `_seedStarterBrain`) and **never reaches the restore**: the seed makes `_checkPrivateBrain()` true, and the horcrux step is guarded on it (`lib/boot.js:410`) |
| `vant headless` | boots through `lib/vant.js`, finds no private brain, and **restores the shipped stone**: 1001 files / 19 brains landed, including the two plaintext `config.json` files with the gate key |

Two first-run commands gave two different answers to "does this install adopt the maintainer's dev brain?".

**Fixed in `#957` (`98cd919a`).** An AUTOMATIC restore now lands only brains the install already has: `_restoreScopeVerdict(payloadBrains, knownBrains)` (`lib/boot.js:624`) is the decision, the horcrux step consults it at `lib/boot.js:674`, and a payload naming a brain outside the stack is skipped by name with the explicit `vant horcrux restore <stone> <password>` command in the warning. On the same fresh install, patched: `vant headless` lands **6 files / 1 brain** instead of 1001 / 19, and says why. `vant start` still seeds and still never restores. Pins: `tests/boot-restore-scope.test.js` (B1-B6).

The explicit command is unchanged on purpose: adopting a foreign tree is a deliberate act, never a side effect of starting a pod.

## What this runbook does not authorise

No key rotation, no stone deletion, no history rewrite. The stones are in git history and in a published tarball; removing them from `HEAD` does not remove them from either. A rotation or a history decision is the owner's, and the census will keep reporting the state until it changes.
