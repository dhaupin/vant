---
version: 0.8.6
permalink: /security/crypto-agility
layout: default
title: Cipher Agility
nav_order: 137
description: How a Vant encrypted record names the algorithm that opens it, which records still read without a name, and what an unknown name refuses.
---

# Cipher agility

An encrypted record must say which algorithm opened it. If it does not, a reader has to assume, and an assumption is a silent downgrade path. This page states the record format, the read rules and the refusals.

## The defect this closes

Before this change `lib/encrypt.js` wrote the cipher as a string literal at both ends, in `encrypt()` and in `decrypt()`. The record did not name it. The key derivation function already had a name field since `vant#598`, so a record could say how its key was derived and still not say how its bytes were sealed.

A record from a build that used a different AEAD was therefore undecidable from the data. The reader assumed AES-256-GCM, a mismatch surfaced as `E_DECRYPT_FAILED`, and that is the same answer a wrong key gives. Two different faults produced one message.

## The record format

Field 0 of the ciphertext names the key derivation function, its cost, and now the cipher:

```text
vant-kdf-v2$scrypt$16384$8$1$<salt hex>$aes-256-gcm:<iv hex>:<authTag hex>:<ciphertext hex>
```

The record is still four colon-separated fields. Only field 0 grew.

| Record written | Field 0 shape | How it reads |
|---|---|---|
| Before `vant#598` | `<salt hex>` | PBKDF2-SHA256, 100,000 iterations, the legacy read path |
| `vant#598` to this change | `vant-kdf-v2$scrypt$N$r$p$<salt>` | scrypt with the recorded cost, AEAD unnamed, read as the default |
| This change and later | `vant-kdf-v2$scrypt$N$r$p$<salt>$<cipher>` | scrypt with the recorded cost, and the named AEAD |

The relay seal still writes the frozen `r/2` wire shape (`opts.envelope: 'legacy'`). That is a wire contract with other systems, not a store, and it is out of scope here.

## The read rules

1. `Encrypt.ciphers()` lists the AEADs this build can open. It answers a copy, and the list is frozen.
2. A record whose field 0 names a cipher in that list opens with it.
3. A record with six header fields has no cipher. It opens with the default AEAD, which is the only one this module ever wrote, so the assumption is checked rather than guessed.
4. A record whose field 0 names anything else is refused with `E_DECRYPT_ALGORITHM`, and the refusal names what this build can open. The name is compared exactly. A case variant does not match.
5. A field count other than six or seven is `E_DECRYPT_FORMAT`. An empty trailing field is therefore a format refusal, not a fallback.
6. A wrong key is still `E_DECRYPT_FAILED`. A tampered cipher name is never reported as a wrong key.

## What this does not do

- It does not add a second cipher. This build writes and reads one AEAD. The point is that a record can now say which one, and that an unknown name refuses instead of being assumed.
- It does not re-encrypt old records. They keep their original read path. There is no migration script and no operator action.
- It does not remove the forward-compatibility cost. A record written by this build names its cipher, and a build that read records before this change cannot parse a seven-field header. An install that rolls back after writing tagged records cannot open them with the older code. Rolling forward is fine in both directions only from this build onward.
- A signature on the header is not part of this change. An attacker who can rewrite field 0 can turn a record into an unknown-cipher refusal, which is a denial, not a disclosure. The auth tag still covers the ciphertext.

## Proof

`tests/crypto-agility.test.js` holds 11 pins:

- a new record names its cipher and round-trips (A1), keeps four fields (A2), and publishes a frozen list (A3);
- a six-field record and a legacy bare-salt record still open (A4, A5);
- an unknown cipher refuses with `E_DECRYPT_ALGORITHM` and names the supported one (A6), a case variant refuses (A7), an empty trailing field is a format refusal (A8), a broken key derivation function is still `E_DECRYPT_FORMAT` (A9);
- a wrong key fails closed (A10) and a tampered cipher name is not reported as a wrong key (A11).

The discrimination limit, stated plainly: the tagged-write pins fail on the tree before this change only because the header has six fields there. They guard the shipped shape. The pins that carry the law are the refusal pins, and they are graded against a hand-built field 0, which the earlier tree could not express at all.
