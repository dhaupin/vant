---
version: 0.8.6
permalink: /adr/0007-key-separation-by-purpose
layout: default
title: "ADR 0007: Key material is separated by purpose, with a legacy shared fallback named"
description: Encryption derives a fresh key per message, envelopes use the route HMAC and the sender's Ed25519 identity key, ballots use Ed25519 keys, and the audit head MAC has its own key while legacy installs without it fall back to the bearer-token secret.
nav_order: 148
---

# ADR 0007: Key material is separated by purpose, with a legacy shared fallback named

## Status

Accepted. The audit head MAC now has a dedicated `VANT_AUDIT_HEAD_SECRET` in `lib/keys`. Fresh installs and legacy `vant init` reruns mint it distinct from `VANT_TOKEN_SECRET` and `VANT_STORAGE_KEY`; an install that leaves it unset keeps the legacy shared `VANT_TOKEN_SECRET` fallback, and `vant doctor --security` warns while that fallback is in use. `docs/security/crypto-export.md` lists every primitive and the line that calls it.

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
- The `VANT_TOKEN_SECRET`, `VANT_STORAGE_KEY` and `VANT_AUDIT_HEAD_SECRET` environment keys pass `lib/keys` at both boot doors; one material under two purposes refuses `ENCRYPT_KEY_INVALID`.
- A ballot and a key rotation sign with the agent's **Ed25519 key**, not with a shared secret, so a voter cannot be forged by a peer that holds a ring key.
- The **audit head and offsite anchor use `VANT_AUDIT_HEAD_SECRET`** when it is set. When the variable is absent, legacy installs fall back to `VANT_TOKEN_SECRET` so old anchors still verify; `resolveAuditHeadSecret()` reports that fallback as `shared: true` and doctor warns. A present but malformed or shorter-than-16-character `VANT_AUDIT_HEAD_SECRET` fails closed with `ENCRYPT_KEY_INVALID` on write and reads the anchor as forged; it never silently falls back.
- Fresh and legacy `vant init` runs mint `VANT_AUDIT_HEAD_SECRET` idempotently (32 bytes, distinct from token and storage keys, mode-0600 `.env`). A legacy install that does not add the line keeps the shared fallback.
- The token secret is a declared secret knob, and a process that starts without it mints an ephemeral signing key and says so out loud, so a restart that invalidates every token is not a mystery.

## Consequences

A compromise of the passphrase does not yield the MAC key, and a route-secret holder cannot speak as a pinned peer or sign its ballots; an explicit `auto` opt-in still accepts an unpinned peer, while the default `required` posture refuses that peer. With the dedicated audit-head key set, rotating `VANT_TOKEN_SECRET` logs clients out but does not invalidate the audit head, and a leaked bearer-token secret cannot forge an audit anchor signed under the dedicated key. Legacy installs that leave `VANT_AUDIT_HEAD_SECRET` unset keep the shared pair until they rerun `vant init` or set the key; doctor reports the fallback as a warning rather than hiding it. Setting the dedicated key on an install whose old anchors were signed with the token secret changes the MAC key: those old anchors fail closed until a new audit write re-anchors the head under the dedicated key (or the operator re-anchors first), so add the key with that one-time rotation in mind. A brain encrypted with one passphrase cannot be opened with another without a re-encrypt of every record. The KDF cost floor is a literal (scrypt N=16384, r=8, p=1), not an operator knob; parameters ride each record so raising the cost later does not orphan old data.

## Alternatives rejected

- One master key derived into every purpose. It reads as separation while one compromise still reaches every use, and the derivation label is not a boundary.
- A per-record random key wrapped by a master key. It is the right shape for a large store, and it is a migration this tree has not earned: the brain is plaintext by default, so a wrapper would protect a small share of the bytes.
- Trust the shared route secret alone. It proves a holder of the key, not which peer sent the envelope; the Ed25519 identity signature is what binds `from`.
- Keep PBKDF2-SHA-256 for new records. It is fast and GPU-friendly; scrypt raises the offline-guess cost, and the record header keeps legacy records readable.

## Evidence

- `lib/encrypt.js` line 71: the scrypt KDF parameters (N=16384, r=8, p=1); line 145 derives with scrypt for new records, line 642 calls it, and line 155 keeps the PBKDF2-SHA-256 100,000-iteration legacy path (declared at line 82).
- `lib/crew-bus.js` line 436: `_signEnvelope` signs the canonical unsigned bytes with the node's identity key; line 453 `_verifyInbound` refuses unsigned, forged and revoked envelopes for a pinned peer; line 592 refuses a node with no route secret (`E_CREW_NO_SECRET`); line 595 HMAC-signs the route envelope with the shared secret.
- `lib/keys.js`: `resolveAuditHeadSecret` chooses `VANT_AUDIT_HEAD_SECRET`, falls back to `VANT_TOKEN_SECRET` only when it is unset, and fails closed on an explicit malformed value; `fromEnv` includes the audit-head purpose when set; `assertSeparated` refuses one material under two purposes; `lib/config.js` `assertKeySeparation` runs at both boot doors (`lib/vant.js`, `lib/boot.js`) before state moves.
- `tests/crew-bus-identity.test.js`: M1, M2 and M4 pin the pinned-peer dispatch, unsigned-forgery refusal and required mode; M12 pins the sender signature.
- `lib/audit.js`: `_anchorKey` resolves the dedicated audit key (or legacy token fallback), `saveLedger` refuses with `ENCRYPT_KEY_INVALID` before writing when the explicit audit key is malformed, `readHead` reports `keySource`/`sharedKey`/`keyInvalid`, and `_writeHead` MACs the head with the resolved secret.
- `lib/audit-anchor.js`: `_anchorKey` uses the same resolver; `publish` refuses a malformed explicit key before rotating or appending; `_sign`/`_verifyMac` use the dedicated key when set and report `keySource`/`sharedKey` in `latest()`.
- `bin/init.js`: `mintInstallSecrets` mints a distinct 32-byte `VANT_AUDIT_HEAD_SECRET` alongside token and storage keys, idempotently and without rotating existing values.
- `lib/doctor-security.js`: `checkAuditAnchor` fails on `keyInvalid`, warns on `sharedKey` (legacy token fallback), and reports the dedicated key on a clean row.
- `tests/known-gap-audit-head-secret.test.js`: pins dedicated-key signing/verification across token-secret changes, legacy token-only fallback, key separation, malformed-key refusal, offsite anchors, init minting, and doctor warnings.
- `lib/auth.js` line 215: an absent token secret mints an ephemeral in-memory signing key and warns, rather than signing with a stable default.
- `lib/config.js` line 1079: the token secret is declared as a secret knob.
- `docs/security/crypto-export.md`: the primitive table, one row per use, with the call site that proves it.
- `tests/known-gap-mesh-signatures.test.js` pins the crew-bus posture (T1132-VANT-H8WC4): the default posture is `required`, so a peer whose key is not pinned is refused, while an explicit `auto` opt-in still accepts it. The suite pins the default, the opt-in and the doctor warning, so the residual is stated in code and tests rather than in a removed known-gaps row.
