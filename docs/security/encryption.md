---
version: 0.8.6
permalink: /security/encryption
layout: default
title: Encryption
nav_order: 74
description: Crypto primitives in lib/encrypt - AES-256-GCM, HMAC token signing, RSA.
---

# Encryption

Reference for the primitives in `lib/encrypt`. For how to use them safely in an agent workflow, see [Best Practices](/vant/security/best-practices).

## Message encryption

Vant uses AES-256-GCM for message encryption. Every method returns an authTag, so tampering is detected on decrypt.

| Method | Algorithm | Auth |
|--------|-----------|------|
| `Encrypt.encrypt/decrypt` | AES-256-GCM | Yes (authTag) |
| `Encrypt.hmacSign/hmacVerify` | HMAC-SHA256 | - |

## GCM nonce budget

AES-256-GCM breaks catastrophically on a nonce reuse: two messages under one
key and one nonce leak the XOR of their plaintexts and hand out enough keystream
to forge. The budget for a random 96-bit nonce is a birthday bound on a 2^96
space - about **2^32 messages per key** before the collision probability is
worth worrying about.

`Encrypt.encrypt(data, key)` never reaches that bound, and the reason is worth
stating plainly: the salt is random **per message**, so PBKDF2 derives a fresh
key for every message and the budget is per-message. There is no long-lived key
to exhaust.

The bound becomes real the moment a caller pins the salt:

```javascript
// A stable key: every message shares one derived key.
const salt = Buffer.from('…16 bytes…', 'hex');
Encrypt.encrypt(data, key, { salt });
```

That path is now counted per `(key, salt)` pair and **refuses** at the budget
with `ENCRYPT_NONCE_BUDGET`:

| setting | default | meaning |
|---|---|---|
| budget | 1,048,576 messages | 4096x margin under the 2^32 bound |
| `VANT_GCM_NONCE_BUDGET` | unset | raise or lower it (a positive integer) |
| `Encrypt.nonceUsage(key, salt)` | - | `{used, budget, remaining}` for a pinned key |

**Rekeying means a new salt** - that is what changes the derived key, and every
ciphertext carries its own salt, so old data still decrypts after a rekey.

The counter is per process: it bounds one long-lived runtime, not a fleet. An
install that pins a salt should also rotate it on a schedule (a salt per
reporting period, say), because a restart resets the count.

## Token signing

| Method | Algorithm |
|--------|-----------|
| `Encrypt.signToken` | HMAC-SHA256 |
| `Encrypt.verifyToken` | HMAC-SHA256 |

Fail-closed laws (audit rounds 4/5): a non-string or EMPTY secret is refused -
`signToken` throws typed `ENCRYPT_KEY_REQUIRED`, and a token minted under the
empty key no longer verifies; `hmacSign`/`hmacVerify` are total (an
unverifiable body/key answers a typed refusal or `false`, never a raw throw).

## RSA

| Method | Algorithm | Min Key Size |
|--------|-----------|--------------|
| `Encrypt.rsaKeyPair` | RSA | 2048 bits |
| `Encrypt.rsaEncrypt/decrypt` | RSA-OAEP-SHA256 | 2048 bits |
| `Encrypt.rsaSign/Verify` | RSA-SHA256 | 2048 bits |

## Environment variables

| Variable | Purpose |
|----------|---------|
| `VANT_TOKEN_SECRET` | Secret for signing auth tokens |
| `VANT_API_KEY` | Server authentication |
| `VANT_MSG_ENCRYPTED` | Enable message encryption (default: true) |

Token payloads are base64 (visible, signature-protected, not secret). Tokens are signed, not encrypted: use only for data that is safe to expose to the holder. For key hygiene and secret handling in agent workflows, see [Best Practices](/vant/security/best-practices) and [Environment & Limits](/vant/security/environment).

## Related

- [Security](/vant/security/) - Security overview
- [Sudo](/vant/essential/sudo) - Privilege elevation
