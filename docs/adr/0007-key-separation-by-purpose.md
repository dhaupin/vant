---
version: 0.8.6
permalink: /adr/0007-key-separation-by-purpose
layout: default
title: "ADR 0007: Key material is separated by purpose, with one shared pair left"
description: Encryption derives a fresh key per message, envelopes sign with the node secret, ballots use Ed25519 keys, and bearer tokens share one secret with the audit head MAC.
nav_order: 148
---

# ADR 0007: Key material is separated by purpose, with one shared pair left

## Status

Accepted, with one shared pair named as a known gap. `docs/security/crypto-export.md` lists every primitive and the line that calls it.

## Context

Four kinds of key material meet in this tree:

- a passphrase that encrypts a value or a brain file
- a secret that signs a bearer token
- a secret that signs a mesh envelope
- an Ed25519 key that signs a ballot or a key rotation

If one material served every purpose, then the weakest use would expose the strongest one. A MAC key that also encrypts lets a party who verifies a message decrypt with the same bytes. A passphrase that also signs lets an offline guess against a public message test the encryption key directly.

## Decision

- Encryption derives a **fresh key per message** from the passphrase with a random salt carried in the record. New records use the memory-hard KDF scrypt (N=2^14, r=8, p=1) with the derivation parameters in field 0; pre-v2 records keep the PBKDF2-SHA-256, 100,000-iteration read path. The derived key never leaves the one encrypt or decrypt call, so a leaked passphrase does not hand over a MAC key, and a reused ciphertext does not reuse a key.
- A mesh envelope signs with the **registered secret of the sending node**, read from the roster, and a node with no secret fails with `E_CREW_NO_SECRET` before a request leaves the process.
- A ballot and a key rotation sign with the agent's **Ed25519 key**, not with a shared secret, so a voter cannot be forged by a peer that holds a ring key.
- The **bearer token and the audit head MAC share `VANT_TOKEN_SECRET`**. This is the tree's one deliberate shared pair, and it is written down rather than papered over: rotating that secret logs every client out and re-anchors the head in the same operation.
- The token secret is a declared secret knob, and a process that starts without it mints an ephemeral signing key and says so out loud, so a restart that invalidates every token is not a mystery.

## Consequences

A compromise of the passphrase does not yield the MAC key, and a compromise of one node's roster secret does not let that peer sign a ballot. The cost is operational: the shared pair means one rotation touches two surfaces at once, and a brain encrypted with one passphrase cannot be opened with another without a re-encrypt of every record. The KDF cost floor is a literal (scrypt N=16384, r=8, p=1), not an operator knob; parameters ride each record so raising the cost later does not orphan old data.

## Alternatives rejected

- One master key derived into every purpose. It reads as separation while one compromise still reaches every use, and the derivation label is not a boundary.
- A per-record random key wrapped by a master key. It is the right shape for a large store, and it is a migration this tree has not earned: the brain is plaintext by default, so a wrapper would protect a small share of the bytes.
- Sign envelopes with the shared ring key because it already exists. That is the defect recorded in `docs/security/known-gaps.md`: any holder of the ring key can forge any peer.
- Keep PBKDF2-SHA-256 for new records. It is fast and GPU-friendly; scrypt raises the offline-guess cost, and the record header keeps legacy records readable.

## Evidence

- `lib/encrypt.js` line 69: the scrypt KDF parameters (N=16384, r=8, p=1); line 142 derives with scrypt for new records, line 590 calls it, and line 80 keeps the PBKDF2-SHA-256 100,000-iteration legacy path.
- `lib/crew-bus.js` line 588: a node with no secret is refused (`E_CREW_NO_SECRET` at line 591); line 594 signs the envelope with the sending node's registered secret.
- `lib/audit.js` line 640: `_anchorSecret` reads the token secret; line 670 keys the head MAC with it.
- `lib/auth.js` line 215: an absent token secret mints an ephemeral in-memory signing key and warns, rather than signing with a stable default.
- `lib/config.js` line 1064: the token secret is declared as a secret knob.
- `docs/security/crypto-export.md` line 25: the primitive table, one row per use, with the call site that proves it.
- `docs/security/known-gaps.md` line 23: the open mesh-authenticity gap, kept beside the decision so a reader knows what is not claimed.
