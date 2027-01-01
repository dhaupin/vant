---
version: 0.8.6
permalink: /operations/shipped-stone-remint
layout: default
title: Boot Stone Re-Mint
nav_order: 141
description: The re-mint recipe for the two boot stones kept in git (the npm package ships neither) - what each stone currently carries, what a new stone must not contain, how to prove it with the secret census, and what the exposed relay gate key does and does not let a stranger do.
---

# Boot Stone Re-Mint

> **Owner runbook. Written 2026-12-31, deliberately NOT executed.** The two boot stones stay in git, not the npm package: a fresh install ships no boot stone and lands in amnesia with only `models/public/vant/boot/README.md`. Re-minting them changes what a repo clone contains and invalidates a deployment's relay pairings, so the decision and the run belong to the owner. This page is the recipe and the receipt.

## What each repo boot stone carries today

Measured on the tracked checkout, not the packed tarball (the npm package excludes both stones, so `node scripts/shipped-secret-census.js` scans the packed file list and records 0 findings; the baseline in `labs/shipped-secrets-baseline.json` is empty):

| Stone | Size | Payload | Credentials inside |
|---|---|---|---|
| `models/public/vant/boot/axolotl-p_axolotl-os-2026.svg` | 3,481,762 B | 18 brains / 993 files | `relay.gateKey` (64 hex) in `axolotl` and `pairing-ride-pilot`, the SAME value |
| `models/public/vant/boot/axolotl-p_axolotl2026.svg` | 1,520,262 B | 20 brains / 258 files | five agent PRIVATE keys (`mesh-coord`, `mesh-coordinator`, `ring-host`, `wire-member-a` x2), 26 universe seeds |

The seven finding classes the old packed baseline recorded (the packed baseline is now empty):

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

**So:** a fresh npm install inherits neither stone; re-minting keeps a repo clone from carrying them, and rotating replaces them everywhere they are still trusted.

## The scrub (once per source brain, before any mint)

Run this in a **throwaway copy** of the tree, never in the live checkout. `$BRAIN` is the brain the stone is named for.

```bash
# 1. A scratch tree, so the operator's models/ is never the thing being edited.
git -C /workspace/project/vant worktree add --detach /workspace/remint-scratch origin/axolotl
cd /workspace/remint-scratch && npm ci

# 2. Land the brain you intend to ship, and nothing else.
vant horcrux restore models/public/vant/boot/axolotl-p_axolotl-os-2026.svg axolotl-os-2026

# 3. Delete the three classes of material. Each line names what it removes.
rm -f  models/private/$BRAIN/state/agent-keys.json        # agent private keys
rm -f  models/private/$BRAIN/state/universe-manifests.json # universe seeds
node -e 'const fs=require("fs"),p=process.argv[1];const j=JSON.parse(fs.readFileSync(p));delete j.universeSeed;if(j.relay){delete j.relay.gateKey;delete j.relay.channelKey;}fs.writeFileSync(p,JSON.stringify(j,null,2));' \
       models/private/$BRAIN/config.json                   # gateKey / channelKey / universeSeed
```

The `config.json` edit is the one line that must not be a blind `rm`: `relay.channelKey` is the paired rider's binding key and goes with the gate key. Deleting the whole file is also correct if the brain carries no other config the owner wants to keep - inspect it first (`vant config get relay` in that brain).

If the brain must keep its history, `state/genesis.json` and `state/node-registry.json` stay: they carry PUBLIC keys and peer names, which is what the census expects to find in a healthy brain. Private material is the three lines above.

## The mint (one stone, explicit scope)

```bash
# 4. Mint with an EXPLICIT brain scope. In a multi-brain tree an unscoped mint
#    is a refusal (#792), and `--brains all` is what produced the 20-brain stone.
vant horcrux create models/public/vant/boot/axolotl-horcrux.svg '<new-password>' --brains "$BRAIN"
```

Two choices in that line, both the owner's:

- **Constant-label name.** `<brain>-horcrux.svg` carries NO password in the filename (`lib/boot.js` discovers `*-horcrux.svg` beside `*-p_*.svg` since pass 246 / issue #201). That closes the `filename-password` rows without changing the boot contract. Keeping `-p_<pw>.svg` is a legitimate choice - a checkout that boots from the repo stone needs no operator input, while a fresh npm install has no stone and boots in amnesia until the operator creates or restores one - but then the password is public metadata forever, and the row stays as an accepted risk.
- **`refresh` instead of `create`** re-seals the discovered stone IN PLACE with the same path and password. Use it only after the scrub, or it re-seals the credentials you just removed.

## The proof (per stone, all four must hold)

```bash
# 5a. The stone verifies against its own recorded digest.
vant horcrux verify models/public/vant/boot/<stone>.svg

# 5b. The payload names the brains and files it carries, and nothing else.
vant horcrux inspect models/public/vant/boot/<stone>.svg '<new-password>'

# 5c. The package census is clean: neither boot stone ships.
node scripts/shipped-secret-census.js            # expect 0 findings, exit 0
node scripts/shipped-secret-census.js --write    # record the empty baseline if the packed list changed

# 5d. The pins move with the baseline (S1 reads it by name).
node tests/shipped-secrets.test.js
```

`5c` scans the packed file list, which excludes both boot stones; the baseline stays empty. To inspect a repo stone before committing it, copy it into a scratch directory and run `node scripts/shipped-secret-census.js --root <dir>`: a credential or filename-password finding there is a refusal to commit, not a baseline row. Do not use `--write` to accept a credential; the `--write` only records the packed list's clean state.

The seal-time guard (`lib/stone-secrets.js`, called before the encrypt in `lib/transform.js`) refuses a payload that still holds a credential, so a mint that skipped the scrub fails at `5a`'s step with a typed refusal instead of shipping. **Do not pass `--allow-secrets`** to get past it: that flag exists for the private backup lanes (`lib/backup.js`, `lib/export-bundle.js`, `bin/snapshot.js`), and using it here re-opens exactly the finding this runbook closes.

## What the exposed key actually lets a stranger do

Plain words, each claim measured with the file and line where it is enforced.

**The key.** `relay.gateKey` is the relay's shared secret. The pod reads it at `lib/api.js:1256` and uses it in two places: as the inbound HMAC `secret` of the relay route (`lib/api.js:1907`) and as one of the accepted `sealKeys` (`lib/api.js:1918`), where a valid seal over the ciphertext skips the header law. Outbound, `relaySend(relayUrl, gateKey, payload)` signs with `HMAC-SHA256(gateKey, ct)` (`lib/api.js:1962-1972`). The edge refuses a request without it: `web/relay/functions/api/r/relay.ts:149` reads `EDGE_ENV_KEYS.gateKey`, `:175` answers `E_RELAY_GATE_REQUIRED`, and the event stream does the same at `web/relay/functions/api/r/events.ts:100` and `:117`.

**What a stranger with either repo stone can do, if a relay is deployed with that key:**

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

## Fresh install behavior

A fresh install of the npm package ships no boot stone: `models/public/vant/boot/` holds only `README.md`.

| Command | What it does |
|---|---|
| `vant start` | seeds a starter brain (`bin/start.js:276` -> `_seedStarterBrain`) and **never reaches the restore**: the seed makes `_checkPrivateBrain()` true, and the horcrux step is guarded on it (`lib/boot.js:410`) |
| `vant headless` | boots through `lib/vant.js`, finds no private brain and no boot stone, and restores nothing; there is no boot stone to skip or adopt. Create your own with `vant horcrux create`, or fetch one and pass it to `vant horcrux restore <stone> <password>`. |

**Automatic restore scope (fixed in `#957`, `98cd919a`).** An automatic restore lands only brains the install already has: `_restoreScopeVerdict(payloadBrains, knownBrains)` (`lib/boot.js:624`) is the decision, the horcrux step consults it at `lib/boot.js:674`, and a payload naming a brain outside the stack is skipped by name with the explicit `vant horcrux restore <stone> <password>` command in the warning. Before the stones left the package, `vant headless` restored the maintainer's dev brain (1001 files / 19 brains); the package now carries no stone, so a fresh install lands nothing until the operator creates or fetches one. `vant start` still seeds and never restores.

The explicit command is unchanged on purpose: adopting a foreign tree is a deliberate act, never a side effect of starting a pod.

## What this runbook does not authorise

No key rotation, no stone deletion, no history rewrite. The stones remain in git history and in the git tree; the npm package omits both. A rotation or a history decision is the owner's. The package census reports zero findings because neither stone ships.
