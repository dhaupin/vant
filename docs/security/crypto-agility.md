---
version: 0.8.6
permalink: /security/crypto-agility
layout: default
title: Cipher Agility
nav_order: 137
description: How a Vant encrypted or signed record names its algorithm, which records still read without a name, and what an unknown or absent name refuses.
---

# Cipher agility

An encrypted record must say which algorithm opened it. If it does not, a reader has to assume, and an assumption is a silent downgrade path. This page states the record format, the read rules and the refusals.

## The defect this closes

Before this change `lib/encrypt.js` wrote the cipher as a string literal at both ends, in `encrypt()` and in `decrypt()`. The record did not name it. The key derivation function already had a name field since `vant#598`, so a record could say how its key was derived and still not say how its bytes were sealed.

A record from a build that used a different AEAD was therefore undecidable from the data. The reader assumed AES-256-GCM, a mismatch surfaced as `E_DECRYPT_FAILED`, and that is the same answer a wrong key gives. Two different faults produced one message.

## The record format

Field 0 of the ciphertext names the key derivation function, its cost, and now the cipher:

```text
vant-kdf-v2$scrypt$16384$8$1$<salt hex>$aes-256-gcm$aad-v1:<iv hex>:<authTag hex>:<ciphertext hex>
```

The record is still four colon-separated fields. Only field 0 grew.

| Record written | Field 0 shape | How it reads |
|---|---|---|
| Before `vant#598` | `<salt hex>` | PBKDF2-SHA256, 100,000 iterations, the legacy read path |
| `vant#598` to this change | `vant-kdf-v2$scrypt$N$r$p$<salt>` | scrypt with the recorded cost, AEAD unnamed, read as the default |
| This change and later | `vant-kdf-v2$scrypt$N$r$p$<salt>$<cipher>` | scrypt with the recorded cost, and the named AEAD |
| The field-0 binding pass and later | `vant-kdf-v2$scrypt$N$r$p$<salt>$<cipher>$aad-v1` | as above, and the tag authenticates field 0 itself |

The relay seal still writes the frozen `r/2` wire shape (`opts.envelope: 'legacy'`). That is a wire contract with other systems, not a store, and it is out of scope here.

## The read rules

1. `Encrypt.ciphers()` lists the AEADs this build can open. It answers a copy, and the list is frozen.
2. A record whose field 0 names a cipher in that list opens with it.
3. A record with six header fields has no cipher. It opens with the default AEAD, which is the only one this module ever wrote, so the assumption is checked rather than guessed.
4. A record whose field 0 names anything else is refused with `E_DECRYPT_ALGORITHM`, and the refusal names what this build can open. The name is compared exactly. A case variant does not match.
5. A field count other than six or seven - before the optional `nonce-ctr-<n>` and `aad-v1` parts are stripped - is `E_DECRYPT_FORMAT`. An empty trailing field is therefore a format refusal, not a fallback. An unknown `aad-*` marker or an unknown `vant-kdf-v<N>` header is the same typed refusal, never a fallback to no AAD.
6. A wrong key is still `E_DECRYPT_FAILED`. A tampered cipher name is never reported as a wrong key.

## Signed records

The same law applies to a record that carries a signature. A signed record names its algorithm (`alg`) and its key (`kid`, a digest of the pinned public key), and the signature covers both fields. Edit or strip either one and verification fails.

| Record | Where it is written | Refusal on an unknown name |
|---|---|---|
| Crew envelope | `lib/crew-bus.js` | `unknown-alg` (the envelope is not dispatched) |
| Traveler landing row | `lib/traveler.js` | the row is counted `badSignature` |
| Team roster | `lib/team-snapshot.js` | `unknown-alg` (the roster is not adopted) |
| Consensus ballot | `lib/consensus.js` | refused with `E_BAD_SIGNATURE` (ballot is not recorded) |
| Agora vote | `lib/agora-sync.js` | refused with `E_BAD_SIGNATURE` (owner drops the ballot) |

`lib/record-alg.js` owns the registry and the dispatch. `seal(principal, body)` returns `{ alg, kid, sig }`, and `verifySealed({ record, body, pem })` answers on the record's own `alg`:

1. An unknown name is `E_ALG_UNKNOWN`. Nothing is verified - an unknown algorithm is never checked as ed25519.
2. A known name with no implementation in this build is `E_ALG_UNAVAILABLE`. `ml-dsa-65` is in this class today: the id exists, the primitive does not, and a record that claims it is refused rather than trusted.
3. A deprecated name verifies only inside the transition window. Outside it, `E_ALG_DEPRECATED`, and the name is never minted again.
4. A `kid` that does not answer the pinned key is `E_ALG_KID_MISMATCH`, refused before any signature check.
5. A record with **no** `alg` is a record written before this change. It verifies only inside the documented legacy window, and refuses `E_ALG_REQUIRED` after it. The window ends `2027-06-30` and is set by `VANT_ALG_LEGACY_UNTIL`. An unparseable date **closes** the window: a typo cannot reopen the past. A caller that must not accept a pre-stamp record passes `allowLegacy: false`.

### Ballot legacy policy (consensus and agora)

Consensus ballots and agora vote envelopes apply one shared legacy policy. A legacy plain-string ballot (`"yes"`) and a pre-stamp object ballot (only `signature`/`sig`, no `alg`/`kid`) are accepted **only** while the record-alg legacy window is open and the caller did not pass `allowLegacy: false`. Once the window closes (or under `allowLegacy: false`), they are refused everywhere: `mergeTopic()` drops them on both new-topic rebuild and existing-ledger adoption without inflating the adopted count, `tally()` excludes them from every count and reports `legacyRefused`, `get()` hides them and lists `refusedLegacyBallots` with `legacyRefused`, and `verify()` reports `valid: false` with `legacyRefused`/`refusedLegacyBallots`. The un-enrolled check runs **after** this policy, so an un-enrolled principal can no longer keep a legacy ballot alive outside the window. Stamped record-alg ballots keep verifying when the window is closed, and explicit `agentSecret` legacy HMAC ballots cannot be minted outside the window or under `allowLegacy: false`. `tally(topic, { allowLegacy: false })`, `verify(topic, { allowLegacy: false })`, `get(topic, viewerId, { allowLegacy: false })`, `mergeTopic(ledger, { allowLegacy: false })` and `agora-sync.install(bus, { allowLegacy: false })` are the strict entry points; `legacyRefused` is node-local and stays outside the tally hash. Old un-stamped records still need re-casting before the window closes (or the operator reopens `VANT_ALG_LEGACY_UNTIL` until `2027-06-30`).

### Hybrid records (post-quantum readiness)

The id `ed25519+ml-dsa-65` carries both signatures: `{ ed25519, 'ml-dsa-65' }`. Verification requires **both** halves. A missing half is refused (`E_ALG_UNAVAILABLE`), and a forged second half fails even when the first is genuine. Minting a hybrid needs `VANT_ALG_HYBRID=1` and a registered provider for the ML-DSA-65 half; without the flag the seal refuses `E_ALG_DISABLED`, so a hybrid record is never produced by accident. `registerAlgorithm('ml-dsa-65', { sign, verify })` is the seam a real implementation plugs into.

### The migration, stated

Single-algorithm records are not deprecated today. When one is, `deprecate(id)` moves it into rule 3: it keeps verifying inside the window, is never minted after it, and the window is the same documented date. Evidence therefore survives an algorithm change instead of being invalidated by it. The next review of this page is 2027-06-30, the legacy window's end.

### What this does not do (signed records)

- It does not ship a post-quantum primitive. It ships the id, the fail-closed refusal and the dual-verify path, so the primitive drops in without a format change.
- It does not convert old un-stamped ballots automatically. Consensus ballot records now carry `alg`, `kid` and `sig` (with `signature` kept as an alias for older readers), and agora vote envelopes carry the same stamp; pre-stamp ballots with only `signature` and legacy plain-string ballots verify only inside the legacy window (see the ballot legacy policy above). The test's pending ledger is empty, so a **new** direct signing site fails the pin. Operators migrate stored legacy consensus ballots explicitly with the inventory and re-cast tools below.

### Legacy ballot re-cast (T1197-VANT-GHH1B)

Stored legacy ballots (bare strings and pre-stamp objects with no `alg`) have an explicit operator migration path, usable before or after the legacy window closes:

```bash
vant consensus legacy [--json]                 # list stored legacy ballots
vant consensus recast <topic> <agentId> [--json]
vant consensus recast --all [--json]
```

- `consensus.legacyBallots()` (also `consensus legacy`) returns a deterministic inventory sorted by topic then agent id: `{ topic, agentId, shape: 'string' | 'pre-stamp', outcome, ts, legacyWindowOpen, verified? }`. `ts` is `null` for a bare string ballot because a bare string never carried one. A scoped topic follows the same viewer rule as `get()`/`list()` when `viewerId` is passed.
- `consensus.recastLegacyBallot(topic, agentId)` replaces only a legacy ballot with a stamped record-alg ballot for the SAME outcome, using the owning agent's local private key. It preserves a pre-stamp ballot's original `ts` (and any `deposit`); a bare string ballot is stamped at migration time because it never stored a timestamp. The stored ballot carries `alg`, `kid`, `sig`, the `signature` compatibility alias and `verified: true`; the call result carries `recast`, `topic`, `agentId`, `outcome`, `fromShape`, `alg`, `kid`, `sig`, `ts`, `verified`, `hash` and `status`. Re-casting re-derives the ledger tally/hash, emits `vote:recast`, and appends a `consensus_recast` audit row naming topic, agent, outcome, old shape, new algorithm/kid and timestamp (never signature bytes).
- `consensus.recastLegacyBallots({ topic?, agentId? })` (also `consensus recast --all`) walks the matching inventory and returns `{ scanned, recasted, failed, results }`; one refusal never stops the remaining ballots. CLI exit codes: `0` all attempted re-casts succeeded (or nothing to do), `1` a re-cast was refused, `2` usage or unknown flag.
- **The window still governs acceptance, not migration.** Re-cast is allowed after the legacy window closes because it writes a new stamped ballot; tally and verify keep refusing any legacy ballot that has not been re-cast. `allowLegacy: false` callers still refuse un-migrated records.
- **Refusals never mutate the ledger:** unknown topic or agent (`E_NOT_FOUND`), an already-stamped ballot (`CONFLICT`), no enrolled public key or no enrolled-and-local keypair (`E_ALG_NO_KEY`), a local key whose kid differs from the enrolled key (`E_ALG_KID_MISMATCH`), an invalid legacy outcome (`E_VAF_OUTCOME`), or a new stamp that fails verification (`E_BAD_SIGNATURE`). The path never calls `agentKeys.ensure()`, so it cannot invent an identity for an unenrolled principal or overwrite a mismatched local key.
- **Named limits:** re-cast needs both the enrolled public key and the matching local private key on the migrating node; a bare string ballot gets migration time as its `ts`; the ledger stores one ballot per agent per topic, so a legacy ballot already replaced by a newer vote cannot be recovered. Agora vote envelopes that were refused at the door and never stored in a consensus ledger cannot be migrated locally - the sender casts a new stamped ballot (`agoraSync.vote` already seals through record-alg).
- It does not sign encrypted records. Their tag already covers the ciphertext, and `lib/encrypt.js` names its AEAD in the header (above).

## What this does not do

- It does not add a second cipher. This build writes and reads one AEAD. The point is that a record can now say which one, and that an unknown name refuses instead of being assumed.
- It does not re-encrypt old records. They keep their original read path. There is no migration script and no operator action.
- It does not remove the forward-compatibility cost. A record written by this build names its cipher, and a build that read records before this change cannot parse a header with a cipher name. An install that rolls back after writing tagged records cannot open them with the older code. Rolling forward is fine in both directions only from this build onward.
- A signature on the header is not part of this change. Rewriting field 0 to an unknown cipher name refuses before decryption, which is a denial, not a disclosure. The auth tag covers the ciphertext and, when `aad-v1` is present, field 0 itself.

## Proof

`tests/crypto-agility.test.js` holds 11 pins:

- a new record names its cipher and round-trips (A1), keeps four fields (A2), and publishes a frozen list (A3);
- a six-field record and a legacy bare-salt record still open (A4, A5);
- an unknown cipher refuses with `E_DECRYPT_ALGORITHM` and names the supported one (A6), a case variant refuses (A7), an empty trailing field is a format refusal (A8), a broken key derivation function is still `E_DECRYPT_FORMAT` (A9);
- a wrong key fails closed (A10) and a tampered cipher name is not reported as a wrong key (A11).

The discrimination limit, stated plainly: the tagged-write pins fail on the tree before this change only because the header has six fields there. They guard the shipped shape. The pins that carry the law are the refusal pins, and they are graded against a hand-built field 0, which the earlier tree could not express at all.

`tests/alg-agility.test.js` holds 60 pins for signed records (the G1-G11 groups below print as A1-A11 with lettered sub-pins, A12 covers round manifests, and A13 covers inherited-key refusals):

- the registry names each algorithm and its kind (G1), a seal carries `alg` + `kid` and both are covered by the signature (G2), a wrong pinned key is `E_ALG_KID_MISMATCH` (G3);
- an unknown name refuses and is never checked as ed25519 (G4), the legacy window opens and closes on its date and refuses an unparseable one (G5), a deprecated name verifies only inside the window and is never minted after it (G6);
- a team roster and a traveler landing row carry the stamp, and an unknown name is refused on both (G7, G8);
- every direct signing site routes through `lib/record-alg.js` (pending ledger empty), including consensus ballots and agora votes, and a stale entry fails (G9);
- `ml-dsa-65` refuses as unavailable (G10), and a hybrid record verifies only when both halves verify - a missing or forged second half is refused (G11);
- a round manifest carries `alg` + `kid` and refuses both a stripped stamp and an unknown algorithm (A12);
- consensus ballots and agora votes carry `alg` + `kid` + `sig`, verify through record-alg, refuse unknown algorithms, wrong key ids and stripped stamps, and keep legacy un-stamped ballots valid only inside the window; R10-R14 close the residual: closed-window merge/tally/get/verify drop and report legacy string and un-enrolled pre-stamp ballots, `allowLegacy: false` refuses them inside the open window, legacy agora envelopes follow the same rule, and explicit legacy HMAC signing cannot mint outside the window (`tests/known-gap-record-alg-ballots.test.js`); M1-M7 pin the inventory and re-cast migration, closed-window verification after re-cast, refusals that leave the ledger unchanged, fresh-process hydrate/merge, and CLI exit codes (`tests/known-gap-ballot-recast.test.js`).

Discrimination, measured: on the tree before this change the suite cannot load `lib/record-alg.js` at all, and every producer pin (G7, G8) fails because the row carries no `alg`. The stamp-stripping pins (G2, G4) are the ones that grade an attack the earlier tree could not express: it had no field to downgrade.
