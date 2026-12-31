---
version: 0.8.6
permalink: /security/crypto-export
layout: default
title: Cryptography and export control
description: An inventory of the cryptography this project ships, the parameters read from code, the limits measured, and the export-control posture in plain words.
nav_order: 124
---

# Cryptography and export control

This page is a factual inventory. It lists the cryptography the code uses, with a citation for every claim, and it states the export-control posture in plain words.

The maintainers are not lawyers. This page is not legal advice.

Every parameter below was read from the code on this pass. Line numbers can move, so the pin `tests/crypto-inventory.test.js` asserts the code text that carries each value, not the line number.

## Algorithms in use

| Purpose | Algorithm | Where |
|---|---|---|
| Content digest | SHA-256 | `lib/hash.js:56` |
| Keyed digest | HMAC-SHA-256 | `lib/hash.js:96`, `lib/encrypt.js:895` |
| Message encryption | AES-256-GCM | `lib/encrypt.js:29`, `lib/encrypt.js:621`, `lib/encrypt.js:704` |
| Key derivation from a password | scrypt (N=16384, r=8, p=1) for new records; PBKDF2-HMAC-SHA-256, 100,000 for pre-v2 records | `lib/encrypt.js:71`, `lib/encrypt.js:82`, `lib/encrypt.js:153`, `lib/encrypt.js:173` |
| Password hashing | PBKDF2-HMAC-SHA-256, 64-byte output | `lib/encrypt.js:818`, `lib/encrypt.js:828` |
| Auth token signing | HMAC-SHA-256 | `lib/encrypt.js:425`, `lib/encrypt.js:458` |
| Crew envelope signing | HMAC-SHA-256 | `lib/crew-bus.js:595` |
| Webhook signature check | HMAC-SHA-256, timing safe | `lib/webhooks.js:639` |
| Audit head MAC | HMAC-SHA-256 | `lib/audit.js:758`, `lib/encrypt.js:895` |
| Ballot and key rotation signatures | Ed25519 | `lib/agent-keys.js:211`, `lib/agent-keys.js:222` |
| Asymmetric encryption | RSA-OAEP-SHA-256 | `lib/encrypt.js:972`, `lib/encrypt.js:994` |
| RSA signatures | RSA with SHA-256 | `lib/encrypt.js:1015` |
| Image checksum | CRC32, not cryptographic | `lib/hash.js:74` |

No proprietary or closed algorithm appears in this table. Every row is a published standard, and every row is implemented by the Node.js core `crypto` module or by `zlib` for the CRC32 row.

## Parameters measured

| Parameter | Value | Source |
|---|---|---|
| scrypt cost for encryption (write path) | N=16384, r=8, p=1 - one named constant, with a floor asserted by `tests/encrypt-kdf.test.js` | `lib/encrypt.js:71`, `lib/encrypt.js:80` |
| KDF parameters on a record | field 0 of the ciphertext (`vant-kdf-v2$scrypt$N$r$p$salt$cipher$aad-v1` since the field-0 binding pass), read back on decrypt | `lib/encrypt.js:140`, `lib/encrypt.js:220` |
| PBKDF2 iterations for a legacy record | 100,000 | `lib/encrypt.js:82`, `lib/encrypt.js:178` |
| PBKDF2 digest | SHA-256 (legacy read path only) | `lib/encrypt.js:173` |
| Derived key length | 32 bytes | `lib/encrypt.js:30` |
| Salt length | 16 bytes, random per message | `lib/encrypt.js:31`, `lib/encrypt.js:629` |
| Nonce length | 12 bytes, or 16 bytes for a legacy record | `lib/encrypt.js:42`, `lib/encrypt.js:43` |
| GCM nonce budget per pinned salt | 1,048,576 messages | `lib/encrypt.js:281`, `lib/encrypt.js:298` |
| Password hash output | 64 bytes | `lib/encrypt.js:828` |
| Token lifetime clamp | 1000 ms to 7 days | `lib/encrypt.js:441` |
| Minimum RSA key size | 2048 bits | `lib/encrypt.js:957` |
| Audit head secret floor | 16 characters | `lib/keys.js:70` |
| Private key file mode | 0600 | `lib/agent-keys.js:143` |

The nonce budget is per process for the random-nonce pinned-salt path (`Encrypt.encrypt`). A restart resets that count, so an install that pins a salt should rotate the salt on a schedule. Ordered lanes (`traveler`, `audit`) use the durable per-key ledger in `lib/nonce-ledger.js` through `sealLane` and `openLane` instead. `docs/security/encryption.md` states the same rule.

## Limits measured

These are properties the code does not have. They are listed so an operator is not told the cryptography is stronger than it is.

- **The GCM auth tag length is not pinned.** The code never calls `setAuthTagLength`, so it takes the Node.js default of 16 bytes. A future default change would move it without a code change.
- **The KDF cost is not a config key.** The write cost is the named `KDF` constant (scrypt N=16384, r=8, p=1), with a floor asserted by a test so a later edit cannot quietly lower it. An operator cannot tune it - that is deliberate, because a knob that lowers the cost is a way to make the floor quiet.
- **The audit head MAC was keyed on the public payload, and old records still are.** `lib/encrypt.js:895` defines `hmacSign(data, key)`. Until round 78, `lib/audit.js` and `lib/audit-anchor.js` passed the two arguments swapped, so the MAC was keyed on the payload and the secret was the message, and a low-entropy `VANT_TOKEN_SECRET` could be tested offline against a record. Both call sites now key with the secret. Both still ACCEPT a record written the old way, so an upgrade does not report a forgery. A legacy record keeps the weak keying until it is replaced.
- **RSA signature padding is not pinned.** `lib/encrypt.js:1015` defines `rsaSign`, which calls `createSign('SHA256')` at line 1022 and takes the Node.js default padding for that call.
- **One AEAD ships, and the record names it.** `lib/encrypt.js` hardcodes `aes-256-gcm` while several callers pass `{ algorithm: 'aes-256-gcm' }`; a caller must not read the option as crypto agility. The record keeps its four fields. Field 0 names the KDF, its parameters, the salt, the cipher, and the `aad-v1` marker that binds field 0 into the auth tag. Older records without a cipher name are read as `aes-256-gcm`; an unknown name refuses with `E_DECRYPT_ALGORITHM` instead of falling back. The r/2 relay hop envelope is the one exception: its shape is a frozen `web/kit` contract (32-hex salt first), so the wire writes the legacy record by name.
- **The nonce budget only covers a pinned salt.** With the default random salt, the KDF derives a new key per message, so the bound is per message and the counter stays at zero. That is sound, but it means the counter is not a fleet-wide limit.

## Export control posture

This project publishes source code. The source calls published cryptographic primitives from the Node.js standard library. It contains no proprietary cipher, no closed binary, and no hidden key exchange.

In plain words:

- The cryptography here is standard, published, and widely available.
- The project ships no weapon and no exploit.
- Network features are separate from this page, and this page makes no claim about them.
- Export classification depends on the jurisdiction, the end user, and the end use. Standard published cryptography of this kind is commonly not controlled, but a determination is a legal question, not a code question.
- The maintainers are not lawyers and make no control determination here. An operator who needs one should ask counsel in their own jurisdiction.

This page is a factual inventory. It is not a legal opinion, not a warranty, and not a claim about any specific export regime.

## Pins

`tests/crypto-inventory.test.js` reads the modules cited above and refuses when a stated value no longer appears in the code. It also refuses when a cited path does not exist. C13 fails if the audit head MAC stops being keyed by the secret, if the legacy acceptance is removed, or if this page is not updated with either change.

Run it with:

```bash
node tests/crypto-inventory.test.js
```

## Related

- [Encryption](/vant/security/encryption) - the primitives and the nonce budget
- [Security](/vant/security/) - security overview
