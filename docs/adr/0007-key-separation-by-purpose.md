---
version: 0.8.6
permalink: /adr/0007-key-separation-by-purpose
layout: default
title: "ADR 0007: Key material is separated by purpose, with one shared pair left"
description: Encryption derives a fresh key per message, envelopes use the route HMAC and the sender's Ed25519 identity key, ballots use Ed25519 keys, and bearer tokens share one secret with the audit head MAC.
nav_order: 148
---

# ADR 0007: Key material is separated by purpose, with one shared pair left

## Status

Accepted, with one shared pair named as a known gap. `docs/security/crypto-export.md` lists every primitive and the line that calls it.

## Context

Four kinds of key material meet in this tree:

- a passphrase that encrypts a value or a brain file
- a secret that signs a bearer token
- a route secret that signs a mesh envelope, plus an Ed25519 identity key that binds the envelope to its sender
- an Ed25519 key that signs a ballot or a key rotation

If one material served every purpose, then the weakest use would expose the strongest one. A MAC key that also encrypts lets a party who verifies a message decrypt with the same bytes. A passphrase that also signs lets an offline guess against a public message test the encryption key directly.

## Decision

- Encryption derives a **fresh key per message** from the passphrase with a random salt carried in the record. New records use the memory-hard KDF scrypt (N=2^14, r=8, p=1) with the derivation parameters in field 0; pre-v2 records keep the PBKDF2-SHA-256, 100,000-iteration read path. The derived key never leaves the one encrypt or decrypt call, so a leaked passphrase does not hand over a MAC key, and a reused ciphertext does not reuse a key.
- A mesh envelope is **HMAC-signed with the route's shared secret**, and in non-legacy modes also carries the sender's **Ed25519 identity signature** (`alg`, `kid`, `sig`) over the canonical unsigned bytes. A receiver with a pinned key refuses unsigned, forged and revoked envelopes; a node with no route secret fails with `E_CREW_NO_SECRET` before a request leaves the process.
- The `VANT_TOKEN_SECRET` and `VANT_STORAGE_KEY` environment keys pass `lib/keys` at both boot doors; one material under two purposes refuses `ENCRYPT_KEY_INVALID`.
- A ballot and a key rotation sign with the agent's **Ed25519 key**, not with a shared secret, so a voter cannot be forged by a peer that holds a ring key.
- The **bearer token and the audit head MAC share `VANT_TOKEN_SECRET`**. This is the tree's one deliberate shared pair, and it is written down rather than papered over: rotating that secret logs every client out and re-anchors the head in the same operation.
- The token secret is a declared secret knob, and a process that starts without it mints an ephemeral signing key and says so out loud, so a restart that invalidates every token is not a mystery.

## Consequences

A compromise of the passphrase does not yield the MAC key, and a route-secret holder cannot speak as a pinned peer or sign its ballots; an explicit `auto` opt-in still accepts an unpinned peer, while the default `required` posture refuses that peer. The cost is operational: the shared pair means one rotation touches two surfaces at once, and a brain encrypted with one passphrase cannot be opened with another without a re-encrypt of every record. The KDF cost floor is a literal (scrypt N=16384, r=8, p=1), not an operator knob; parameters ride each record so raising the cost later does not orphan old data.

## Alternatives rejected

- One master key derived into every purpose. It reads as separation while one compromise still reaches every use, and the derivation label is not a boundary.
- A per-record random key wrapped by a master key. It is the right shape for a large store, and it is a migration this tree has not earned: the brain is plaintext by default, so a wrapper would protect a small share of the bytes.
- Trust the shared route secret alone. It proves a holder of the key, not which peer sent the envelope; the Ed25519 identity signature is what binds `from`.
- Keep PBKDF2-SHA-256 for new records. It is fast and GPU-friendly; scrypt raises the offline-guess cost, and the record header keeps legacy records readable.

## Evidence

- `lib/encrypt.js` line 69: the scrypt KDF parameters (N=16384, r=8, p=1); line 142 derives with scrypt for new records, line 612 calls it, and line 80 keeps the PBKDF2-SHA-256 100,000-iteration legacy path.
- `lib/crew-bus.js` line 435: `_signEnvelope` signs the canonical unsigned bytes with the node's identity key; line 452 `_verifyInbound` refuses unsigned, forged and revoked envelopes for a pinned peer; line 588 refuses a node with no route secret (`E_CREW_NO_SECRET` at line 591); line 594 HMAC-signs the route envelope with the shared secret.
- `lib/keys.js` line 225: `assertSeparated` refuses one material under two purposes; line 157 `fromEnv` reads the two env purpose keys; `lib/config.js` line 978 defines `assertKeySeparation`, which `lib/vant.js` line 456 and `lib/boot.js` line 149 call before state moves.
- `tests/crew-bus-identity.test.js`: M1, M2 and M4 pin the pinned-peer dispatch, unsigned-forgery refusal and required mode; M12 pins the sender signature.
- `lib/audit.js` line 640: `_anchorSecret` reads the token secret; line 670 keys the head MAC with it.
- `lib/auth.js` line 215: an absent token secret mints an ephemeral in-memory signing key and warns, rather than signing with a stable default.
- `lib/config.js` line 1064: the token secret is declared as a secret knob.
- `docs/security/crypto-export.md` line 25: the primitive table, one row per use, with the call site that proves it.
- `tests/known-gap-mesh-signatures.test.js` pins the crew-bus posture (T1132-VANT-H8WC4): the default posture is `required`, so a peer whose key is not pinned is refused, while an explicit `auto` opt-in still accepts it. The suite pins the default, the opt-in and the doctor warning, so the residual is stated in code and tests rather than in a removed known-gaps row.
