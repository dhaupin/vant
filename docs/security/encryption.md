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
| `Encrypt.encrypt/decrypt` key derivation | scrypt (N=2^14, r=8, p=1) | - |
| `Encrypt.hmacSign/hmacVerify` | HMAC-SHA256 | - |

## GCM nonce budget

AES-256-GCM breaks catastrophically on a nonce reuse: two messages under one key and one nonce leak the XOR of their plaintexts and hand out enough keystream to forge. The budget for a random 96-bit nonce is a birthday bound on a 2^96 space - about **2^32 messages per key** before the collision probability is worth worrying about.

`Encrypt.encrypt(data, key)` never reaches that bound, and the reason is worth stating plainly: the salt is random **per message**, so the KDF derives a fresh key for every message and the budget is per-message. There is no long-lived key to exhaust.

The bound becomes real the moment a caller pins the salt:

```javascript
// A stable key: every message shares one derived key.
const salt = Buffer.from('…16 bytes…', 'hex');
Encrypt.encrypt(data, key, { salt });
```

That path is now counted per `(key, salt)` pair and **refuses** at the budget with `ENCRYPT_NONCE_BUDGET`:

| setting | default | meaning |
|---|---|---|
| budget | 1,048,576 messages | 4096x margin under the 2^32 bound |
| `VANT_GCM_NONCE_BUDGET` | unset | raise or lower it (a positive integer) |
| `Encrypt.nonceUsage(key, salt)` | - | `{used, budget, remaining}` for a pinned key |

A pinned salt may be a Buffer or an even-length hex string, 8 to 64 bytes. Encrypt, sealLane, and nonceUsage normalize and validate the same shape and length, so a write that succeeds always has a readable record. The default salt remains 16 random bytes per message.

**Rekeying means a new salt** - that is what changes the derived key, and every ciphertext carries its own salt, so old data still decrypts after a rekey.

That counter is per process: it bounds one long-lived runtime, not a fleet. An install that pins a salt should also rotate it on a schedule (a salt per reporting period, say), because a restart resets the count.

### The counting nonce, and why it needs a durable sequence (vant#699)

A **random** nonce spends budget. A **counter** nonce spends nothing - but only if the sequence it counts with can never repeat. A per-process Map cannot give that guarantee: it restarts at zero on every boot, so two runs of the same install would mint the same nonce under the same key. That is worse than random, because the collision is certain instead of unlikely.

So the counter is not a Map. It lives in protocol state, one row per `keyId` (`sha256(key + salt)`), in `state/nonce-ledger.json`:

| field | meaning |
|---|---|
| `issued` | the last sequence handed out |
| `opened` | the highest sequence this install has accepted |

The rules the ledger enforces:

- **durable** - the sequence survives a restart. The next boot resumes after the last number it issued, it never starts again at zero;
- **single-writer** - every allocation runs under the brain's cross-process lock. Two writers cannot read the same value and both mint it. A lock that cannot be taken refuses with `ENCRYPT_NONCE_BUSY`; it never falls back to a random nonce under a pinned salt, which is the collision it exists to stop;
- **behind the world refuses** - a caller may pass `floor`, the highest sequence it has already seen, and the lane adds the PEER's mark on its own (see below). A ledger whose `issued` is below that floor is a restored backup or a cloned brain, and it refuses with `ENCRYPT_NONCE_ROLLBACK` rather than replay numbers already used elsewhere;
- **a replay refuses** - opening a record whose sequence is at or below `opened` refuses with `ENCRYPT_NONCE_REPLAY`. The AEAD tag is checked FIRST, so a forged record can never move the high-water mark;
- **bounded** - one row per key, capped at 512 keys, refusing a new key past the cap with `ENCRYPT_NONCE_LEDGER_FULL`. Forgetting a row would forget a high-water mark, which is the one thing the ledger is for.

Only the two lanes that have a real order may use it - **traveler packets** (steps in sequence) and **audit rows** (`seq`). Every other caller keeps the random nonce, because nothing else in this tree can prove a non-repeating order. The lane list is `Encrypt.orderedLanes()`, and any other lane refuses with `ENCRYPT_NONCE_LANE`:

```javascript
// Ordered lane: the sequence rides the record as `nonce-ctr-<n>` in field 0.
const rec = await Encrypt.sealLane('audit', row, key, { salt });
const { plaintext, seq } = await Encrypt.openLane('audit', rec, key);

// Any other lane keeps the random nonce.
const plain = Encrypt.encrypt(value, key);
```

The record is still the same four `:` fields. A record with no `nonce-ctr-<n>` took a random nonce, and every record written before this pass keeps opening - no migration script, no rewrap.

The first real caller is the traveler wire. `lib/crew-bus.js` seals a packet with `laneSeal` and opens it on landing with `laneOpen`, both on the `traveler` lane. The bus derives the key from the route's shared secret and the SENDER's name (`sha256(domain, lane, sender, secret)`), so the HMAC secret never leaves the transport and two nodes never count into one sequence. The salt is a fixed public constant: a salt is not a secret, and a stable salt is what keeps the ledger row stable across restarts (a new salt is a rekey, with a new sequence). A retry is a fresh seal (a new number) and still lands; a byte-identical wire record refuses with `ENCRYPT_NONCE_REPLAY`. The audit lane stays available and unclaimed - audit rows are HMAC-chained, and a sealed row store is its own slice.

The lane must be a message consumed once. Do not seal an at-rest store this way: a reader that opens the same file twice would refuse its own second read.

### The floor comes from the peer (offsite high-water)

`issued` is what THIS install handed out. It cannot know what a peer has already accepted, so a brain restored from an older backup reads a low `issued` and would mint numbers the peer has consumed. The peer refuses them, but only after the sender has shipped a doomed record - and the sender learns nothing.

So the landing ACK for a sealed traveler carries `lane: { keyId, opened }`: the highest sequence that peer opened for the lane. It rides a success AND a replay refusal, because a refusal is exactly when the sender needs to learn it is behind. `sendTraveler` persists the mark in `state/nonce-offsite.json` - its own file, so restoring the ledger alone does not restore the mark - and `allocate()` reads it for the keyId it is about to mint. A ledger below the mark refuses `ENCRYPT_NONCE_ROLLBACK` locally, before the wire. The caller cannot forget the floor because it is not the caller's argument.

The offsite store follows the ledger's own law: the mark is monotonic (a lower report never lowers it), it takes the same cross-process lock, and a present file that does not parse refuses with `ENCRYPT_NONCE_LEDGER_CORRUPT` instead of reading as zero. A missing file means "no peer has reported a mark yet".

Two more limits are stated rather than implied. **A damaged ledger refuses.** A missing `state/nonce-ledger.json` is a fresh install; a present file that does not parse refuses with `ENCRYPT_NONCE_LEDGER_CORRUPT` instead of resetting the marks, for the same reason the audit ledger never reads a torn file as empty. **Field 0 is authenticated** for every at-rest record this build writes; the section below names the marker and the compatibility rule.

## Key derivation and its cost floor

A passphrase is not a key. `Encrypt.encrypt(data, passphrase)` derives one with **scrypt**, which is memory-hard: the GPU advantage a fast KDF leaves open is the difference between "encrypted" and "encrypted in name".

| Parameter | Value | Meaning |
|-----------|-------|---------|
| KDF | scrypt | memory-hard, in Node's core `crypto` |
| `N` | 16384 (2^14) | CPU/memory cost (~16 MiB per derivation) |
| `r` | 8 | block size |
| `p` | 1 | parallelism |
| salt | 16 random bytes per message (pinned salts: 8 to 64 bytes) | carried in the record |
| measured cost | ~32-44 ms | this runner class, 5-run mean |

For comparison, the old path used PBKDF2-SHA256 with 100,000 iterations, ~14.7 ms on the same runner. scrypt at these parameters is the write policy.

**The parameters ride the record.** The ciphertext still has four fields, and field 0 names the KDF and its cost:

```text
vant-kdf-v2$scrypt$16384$8$1$<salt hex>$<cipher>$aad-v1:<iv hex>:<authTag hex>:<ciphertext hex>
```

A record written after vant#595 names its cipher in field 0 (`aes-256-gcm` today). A record without that part is read as `aes-256-gcm`, so older data still opens; an unknown cipher refuses with `E_DECRYPT_ALGORITHM`. The full rule, and the older shapes, are in [crypto-agility.md](/vant/security/crypto-agility).

### Field 0 is authenticated

The AEAD tag covers the plaintext. It did not cover field 0, and field 0 carries the counter sequence (`nonce-ctr-<n>`) that `openLane()` uses to move the durable high-water mark. A holder of a ciphertext could rewrite that number under a valid tag, and one edited field would then deny every later genuine row on the lane.

Every at-rest record now ends field 0 with `aad-v1`, and the tag is computed over `vant-field0-v1 NUL <field 0 as written>` (`cipher.setAAD` on write, `decipher.setAAD` on read). The marker lives inside field 0, so the record keeps its four colon-separated fields.

| Record | Field 0 ends with | How it reads |
|--------|-------------------|--------------|
| At rest, this pass and later | `...$<cipher>$aad-v1` | field 0 authenticated, then the tag check |
| At rest, before this pass | `...$<cipher>`, or six fields | no AAD, exactly as written, forever |
| Relay wire (`envelope: 'legacy'`) | `<salt hex>` | no AAD, the frozen wire shape |

The only fallback keys on the ABSENCE of a marker. An unknown marker (`aad-v2`) or an unknown `vant-kdf-v<N>` header refuses with `E_DECRYPT_FORMAT`; it never falls back to "no AAD". Removing the marker from a marked record fails the tag - it does not downgrade the record. `tests/encrypt-field0-aad.test.js` holds both directions, and its tamper pins fail on the pre-fix tree.

A record written before this format has a bare salt in field 0 and is read with PBKDF2-SHA256 at 100,000 iterations forever. That is why no migration is needed, and it is why the cost could change at all: a reader takes the parameters from the record, not from the code.

**One exception, and it is a wire.** The r/2 relay hop envelope has a frozen shape (`web/kit/contracts/relay-contract.js`: 32-hex salt first, four fields), so the relay seal calls `Encrypt.encrypt(..., { envelope: 'legacy' })` and writes the bare-salt record. A peer that has not upgraded can still read it. At-rest records - storage, memory, stego, msg - use the v2 header. A decrypt reads both, and `tests/encrypt-kdf.test.js` D9 holds the split.

**The floor is tested, not tunable.** There is no env knob for these values: a knob that can weaken a cost floor is the defect wearing a configuration name. `tests/encrypt-kdf.test.js` hardcodes the floor (N >= 16384, r >= 8, p >= 1) and compares it to `Encrypt.KDF`; lowering the constants fails the suite in three places (the recorded cost, the floor, and the >= 20 ms timing pin). The same suite proves a pre-v2 record and a v2 record under an older parameter set both still decrypt.

## Token signing

| Method | Algorithm |
|--------|-----------|
| `Encrypt.signToken` | HMAC-SHA256 |
| `Encrypt.verifyToken` | HMAC-SHA256 |

Fail-closed laws (audit rounds 4/5): a non-string or EMPTY secret is refused - `signToken` throws typed `ENCRYPT_KEY_REQUIRED`, and a token minted under the empty key no longer verifies; `hmacSign`/`hmacVerify` are total (an unverifiable body/key answers a typed refusal or `false`, never a raw throw).

## Key hierarchy and separation

One secret must not do two jobs: a leak of the MAC key would become a token forgery, and a protocol flaw in one use would contaminate the other. `lib/keys` holds the rule and the derivation.

```text
root key (a secret the caller holds, optional)
  -> purpose key   HKDF-SHA256(root, info="vant:purpose:<purpose>")
       purposes: token | bus | storage | sign | audit-head
  -> key id        kid_<12 hex> - a public label for logs and audit rows
```

A purpose key is either its **own** material (`VANT_TOKEN_SECRET`, `VANT_STORAGE_KEY`, `VANT_AUDIT_HEAD_SECRET`, a bus secret handed to `configure()`, a signing key file) or **derived** from the root. Both are supported. The same material under two purposes is refused.

| Call | What it answers |
|------|-----------------|
| `keys.derive(root, purpose, {label})` | a 32-byte purpose key, distinct per purpose and label |
| `keys.fromEnv(env)` | the records the environment declares (`VANT_TOKEN_SECRET`, `VANT_STORAGE_KEY`, and `VANT_AUDIT_HEAD_SECRET` when set) |
| `keys.audit(records)` | `{ok, checked, keys, collisions}` - one `kid` per key, no secret material |
| `keys.assertSeparated(records)` | the same verdict, or a typed `ENCRYPT_KEY_INVALID` refusal naming the colliding purposes |
| `keys.kid(material)` | the public `kid_...` label for one key |

A runtime secret (the crew-bus HMAC key, a signing key file) is not visible to `fromEnv()`. A caller that holds one passes it as a record, and the audit grades it the same way. A root that doubles as a working key is refused: a root that is used directly is not a root.

**Enforced at boot.** `lib/config.js` `assertKeySeparation()` puts the resolved environment through the rule, and BOTH boot doors call it before any state moves: `lib/vant.js` init (the programmatic runtime) and `lib/boot.js` init (the layer boot used by the API and MCP doors). A configuration where two purposes share the same material (for example `VANT_TOKEN_SECRET` and `VANT_STORAGE_KEY`) is refused with the typed `ENCRYPT_KEY_INVALID`; the message names the colliding purposes and their sources, never the material. A stock install with one key, or none, still starts: an absent key is skipped, not a collision.

`vant health` carries the same verdict as a `keys` row: `ok` with the accounted purpose keys and their `kid` labels, or `fail` naming the collision. The row is computed from the live environment, so a health process that never booted still answers honestly.

**What boot cannot see**, stated because a green row must not imply more: runtime-only purposes. The crew-bus HMAC secret and a signing key file are not environment variables; a caller that holds one passes it as a record to `assertKeySeparation(extra)` / `keys.audit(records)` and it is graded the same way.

### Audit-head key: strict policy and legacy re-anchor migration

The audit head (`.audit-head.json`) and the offsite anchor records are MACed with `VANT_AUDIT_HEAD_SECRET` when it is set. A legacy install that leaves it unset keeps the shared `VANT_TOKEN_SECRET` fallback, reported by `audit.readHead()` as `sharedKey: true` and warned by `vant doctor --security`.

- **Strict policy.** `VANT_AUDIT_HEAD_REQUIRE_DEDICATED=1` or `true` refuses the shared fallback with typed `ENCRYPT_KEY_INVALID` on writes, reads and offsite publication; a missing dedicated key fails closed instead of silently falling back. `0`, `false` or unset keep today's warned legacy fallback, and any other value fails closed naming the variable. With the dedicated key present, the strict mode works end to end.
- **Adding the key to a legacy install.** Setting `VANT_AUDIT_HEAD_SECRET` on an install whose old anchor was MACed with the token secret changes the MAC key, so the old anchor fails closed until it is re-anchored. `vant init --reanchor-audit-head` (add `--json` for machine output) loads the cwd `.env` safely, requires a valid dedicated key distinct from `VANT_TOKEN_SECRET`, verifies the ledger rows and chain, the anchor-to-ledger binding and the old token MAC (both the current and the round-78 legacy MAC order), then rewrites the local head under the dedicated key. When an offsite anchor directory is configured, every sink record is verified under the new key or the old token secret and re-MACed under the dedicated key; an unverified sink record refuses the whole migration before any local write. The migration then appends one `audit:head-reanchored` row (`from`, `to`, `seq`, `offsiteRecords`), so the head advances under the dedicated key and the trail verifies clean.

```bash
vant init --reanchor-audit-head --json
```

- **A head that predates every key is adopted, not re-anchored.** On a tree with no `VANT_AUDIT_HEAD_SECRET` yet, an audited write still writes the ledger and its head anchor - with no MAC at all, because there is nothing to sign with (`vant qc` is the write the CLI banner advertises, so `qc` before `init` is the ordinary way in). Once a key exists an unsigned head reads as a forgery, which is correct: an unsigned head could be lowered to hide a tail cut. `vant init` is the only process that can tell "written before the key" from "forged", so the run that mints the key adopts such an anchor (`audit.adoptKeylessHead()`, one `audit:head-keyless-adopted` row) after checking that the anchor carries no MAC at all, that it equals the current ledger head, and that every row and chain link still verifies. If the same pre-key write is also plaintext while this run turns encryption at rest on, `init` seals the trail first. `--reanchor-audit-head` deliberately does not do this: it proves a head by its old MAC, so it reports the keyless case by name and points at `vant init`. Pins: `tests/audit-anchor-keyless-adopt.test.js` A1-A12.
- **Refusals and idempotence.** Re-anchoring refuses with exit `1` and changes nothing when the dedicated key is missing, malformed or equal to the token key, when the strict policy value is malformed, when the anchor is absent, forged or does not match the current ledger head, when a ledger row or chain link does not verify, or when the legacy MAC cannot be verified under a usable `VANT_TOKEN_SECRET`. Rerunning after a successful migration changes nothing and reports `alreadyMigrated: true`. No key material is printed.
- **Limits.** Re-anchoring is an explicit operator migration, not automatic; an install without a dedicated key keeps the fallback unless the strict policy is enabled. The old token secret must remain available during migration to verify the legacy anchor, and the offsite sink files are rewritten in place (atomically per file). It does not change ledger rows or encryption posture.

## RSA

| Method | Algorithm | Min Key Size |
|--------|-----------|--------------|
| `Encrypt.rsaKeyPair` | RSA | 2048 bits |
| `Encrypt.rsaEncrypt/decrypt` | RSA-OAEP-SHA256 | 2048 bits |
| `Encrypt.rsaSign/Verify` | RSA-SHA256 | 2048 bits |

## Secrets on disk

A secret is only a secret while nobody else can read it. Vant keeps two files that can hold one: `.env` (minted by `vant init`, mode 0600) and the brain config `models/private/<brain>/config.json` (written by `vant config set`, mode 0600 through the storage layer). The write contract is pinned: `config set` replaces a looser mode with 0600, and it never writes a secret file with a mode that group or other can read.

### The CLI `.env` loader

`vant init` mints three distinct 32-byte hex keys into the cwd `.env` with mode 0600: `VANT_TOKEN_SECRET`, `VANT_STORAGE_KEY` and `VANT_AUDIT_HEAD_SECRET`. On a fresh install it also writes `VANT_STORAGE_ENCRYPT=required` when no explicit setting exists and `VANT_AUDIT_HEAD_REQUIRE_DEDICATED=1` when the dedicated key is distinct. A rerun never rotates an existing key and never overwrites an existing `VANT_STORAGE_ENCRYPT` or `VANT_AUDIT_HEAD_REQUIRE_DEDICATED` value. The CLI entry points (`bin/vant.js`, `bin/start.js` and direct `bin/health.js`) load that file before config, storage or the VAF chain reads the environment, so a fresh install enforces the required posture without a manual export. `vant init` itself writes the keys before loading the file.

The loader (`lib/primitives.js` `loadEnvFile`) reads only the cwd `.env`; symlinks, non-regular files, files with group/other access and unreadable files are skipped with a warning. It never prints values, a second load is a no-op, and variables already set in the process environment always win. The full loader rules are on [Environment & Limits](/vant/security/environment). Installs with no `.env` and direct library callers keep the plaintext default unless they export the encryption variables themselves.

On the read side, `lib/config.js` checks the mode of the brain config before it parses it. A file with group or other bits set (0644, 0640, 0664) is still read - refusing to read the operator's own config would lock them out of their install - but the read logs a warning that names the mode and the exact command that fixes it (`chmod 600 <absolute path>`). A stricter mode such as 0400 is left alone: a read never loosens a mode.

`vant config get` and `vant config list` mask secret keys as `****`, with no part of the value. `vant config list env` masks a set secret as a four-character prefix plus `****` (for example `abcd****`), so four characters of the value still print there. The one plain-text path is `vant config get <key> --reveal`, which needs an interactive terminal and an explicit `y`; a piped or CI invocation refuses with exit 2 instead of writing the key to a log.

An OS keychain is an OPTIONAL backend, off by default, with no added dependency. Set `VANT_KEYCHAIN=1` and `resolveAuthKey()` asks the platform's own tool for service `vant`, account `auth`: `security find-generic-password -s vant -a auth -w` on macOS, `secret-tool lookup service vant account auth` on Linux. Store the value with the same tool (`security add-generic-password` or `secret-tool store --label='vant auth' service vant account auth`). A missing tool, a locked keychain or no entry answers null and the resolver falls through to its other sources. An exported `VANT_AUTH_KEY` still wins over the keychain, and the keychain wins over the persisted `mcp.apiKey`, so moving off the file needs no other change. `vant` ships no keychain writer; that command is the operator's.

## The brain tree at rest

A brain is the most sensitive artifact in the product: the operator's context, decisions and work. Fresh installs created by `vant init` encrypt at rest by default: `.env` carries a distinct `VANT_STORAGE_KEY`, `VANT_STORAGE_ENCRYPT=required` and `VANT_AUDIT_HEAD_REQUIRE_DEDICATED=1` when the audit-head key is distinct, the CLI loads it, and the first brain config plus seeded starter files and `models/state.json` are sealed. Existing plaintext installs can switch through the guided `vant init --encrypt-existing` path (below); installs without `.env` and direct library use that does not set the variables still store plaintext. When encryption is on it covers the brain itself, not only the generic file store:

```bash
export VANT_STORAGE_KEY='<a long random string>'
export VANT_STORAGE_ENCRYPT=1     # or required for the strict boot posture
```

The accepted `VANT_STORAGE_ENCRYPT` values are `1`/`true` (enable, legacy lazy posture), `required` (enable and refuse boot when the key is missing or empty), and `0`/`false`/unset (off). Any other value fails closed with `CONFIG_INVALID` and names the accepted values.

With those two set, the brain writer seals each text file as `vant-enc:v1:` + AES-256-GCM ciphertext (the same envelope `lib/storage/file.js` already used). A file written by the brain writer opens in the file store and vice versa. A read without `VANT_STORAGE_KEY` refuses with `STORAGE_DECRYPT_KEY_REQUIRED`; it never falls back to plaintext. Text files only: images and other binary payloads in the brain tree are left alone, because decrypting them as UTF-8 would corrupt them.

### Required key at boot

`VANT_STORAGE_ENCRYPT=required` closes the lazy half of the opt-in posture. When `VANT_STORAGE_KEY` is missing or empty, `vant start`, `boot.init()` and `vant.init()` refuse with `STORAGE_ENCRYPT_KEY_REQUIRED` before writing any state (no starter files, no `models/state.json`, no migration). The same posture makes `new FileStorage()`/`new BrainStorage()` refuse reads and writes without a key instead of falling back to plaintext. `VANT_STORAGE_ENCRYPT=1` keeps its existing behavior: stores refuse when they are used without a key, and `vant start` skips the starter seed loudly instead of writing plaintext. `vant init` writes `required` for fresh installs; an existing plaintext install switches through `vant init --encrypt-existing`, and an environment with no `.env` and the variable unset still stores plaintext until the operator opts in or runs that flag.

Encryption on is fail-closed for the brain tree, the rotated audit archive files (`models/audit-rotate/audit-<digits>.json`), the prune receipt `models/audit-rotate/.audit-pruned.json` and the state pointer `models/state.json`. With `VANT_STORAGE_ENCRYPT=1`/`required` and a key, a read of a plaintext file in `models/private/<brain>/` or `models/public/<brain>/`, or of a plaintext audit archive, prune receipt or state pointer, through the brain reader or the file store refuses with `STORAGE_BRAIN_PLAINTEXT_MIGRATION_REQUIRED` and names `brain.migrateAtRest()`; it never serves the plaintext. The same posture seals the starter files `vant start` writes when it seeds a fresh brain, and a seed with no key is skipped loudly instead of writing plaintext. The brain config `models/private/<brain>/config.json` lives inside the brain tree, so the same gate and migration cover reads through the file store. Other stores outside the models tree keep the mixed-store rule: sealed files decrypt and plaintext files still open. Snapshots (`.snapshots`) and legacy plaintext WAL records inside a migrated tree are sealed by the same migration; legacy `.wal` records are re-journaled sealed and orphan plaintext blobs are removed. Files outside the sealable text set (images and other binary payloads) are skipped by the migration and are not refused.

### Migrating an existing brain

`brain.migrateAtRest()` seals a tree in place. With no options it seals the active private brain tree (including its `.snapshots` tree and any `.wal` journal), the `models/audit-rotate/audit-<digits>.json` archive family, the prune receipt `.audit-pruned.json`, and the `models/state.json` pointer; it also seals `models/.snapshots` and scrubs `models/.wal` when present. `{ root }` seals one specific tree only, including its own snapshots and WAL; `{ root, modelsRoot }` also seals that models root's state pointer, audit archives, prune receipt, `.snapshots` and `.wal`. It is idempotent: a file that is already sealed is decrypted to verify it and left untouched, so a second run seals 0 and never double-encrypts. Each plaintext file is sealed, opened again, compared to the original, and only then atomically replaced. Pre-encryption snapshots are sealed so `restoreSnapshot()` works under encryption; legacy plaintext WAL records are re-journaled sealed and unreferenced plaintext blobs are removed. A plaintext or unopenable WAL record that cannot be cleaned, or an unparseable journal line, lands in `errors`; any failure makes `ok` false, so a partial migration is never reported as clean.

```js
const brain = require('./lib/brain');
const report = brain.migrateAtRest();   // or { root } for a specific tree
// { scanned, sealed, alreadySealed, verified, skipped, walScrubbed, walBlobsRemoved, errors, ok }
```

Run the migration before reading under encryption-on: a plaintext brain tree or audit archive refuses reads (`STORAGE_BRAIN_PLAINTEXT_MIGRATION_REQUIRED`) until it is sealed. A brain that reads the public side needs `brain.migrateAtRest({ root: '<models>/public/<brain>' })` too, because the refusal covers both brain roots. For an existing plaintext install, rerunning plain `vant init` adds a storage key when absent but leaves `VANT_STORAGE_ENCRYPT` unset when the models tree already has brain content, so the next start does not fail.

### Guided migration: `vant init --encrypt-existing`

`vant init --encrypt-existing` (with `--yes` for non-interactive runs) is the explicit migration path for an existing plaintext tree. It mints any missing `VANT_TOKEN_SECRET`, `VANT_STORAGE_KEY` and `VANT_AUDIT_HEAD_SECRET` (distinct, never rotating existing values), writes `VANT_STORAGE_ENCRYPT=required` when `.env` has no posture line, loads `.env`, and then runs `brain.migrateAtRest()` on the active brain tree plus the models audit archives, prune receipt and state pointer. It prints the scan/seal counts and exits `1` on any migration error or refusal.

The command refuses with exit `1` and changes nothing (no `.env`, `config.ini`, or brain file writes) when `.env` already carries an explicit disabling posture (`VANT_STORAGE_ENCRYPT=0`, `false`, `off`, or an empty value). An explicit enabling posture (`1` or `true`) is kept as written and the tree is still sealed. Rerunning the flag is idempotent: keys stay the same, already sealed files are verified and left byte-identical, and a second run seals 0 files. A plain `vant init` rerun without the flag keeps the legacy plaintext tree unchanged and names the flag as the guided path.

The remaining named limits stay honest: installs without `.env`, untouched direct library use, and boot without an explicit posture still store plaintext, and sealing stays the operator's explicit act (no forced migration). The default `migrateAtRest()` covers the active brain tree, not other brain directories; seal those with `{ root }` as above. Binary payloads outside the sealable text set are skipped.

Losing the key is an explicit condition, not a silent one: every sealed file then refuses to open with `STORAGE_DECRYPT_KEY_REQUIRED`, and nothing rewrites it as plaintext. Keep the key outside the brain (a password manager or the OS keychain); the ciphertext does not carry it.

`vant doctor --security` reports the posture in its `brain-at-rest` row: `ok` when encryption is on and sampled files are sealed, `warn` when the brain is plaintext (no `.env`/legacy installs), and `fail` when encryption or `required` is requested without a key, a posture value is invalid, or a file is still plaintext under an encryption-on posture. A `required` row with no key names `STORAGE_ENCRYPT_KEY_REQUIRED` so the boot refusal and the doctor verdict agree. The sampler checks the brain trees, `models/state.json`, audit archives, the prune receipt and snapshot manifests/text data; it reports the first plaintext file path and skips files that are absent.

## Key recovery escrow

Losing the key is the one failure at-rest encryption cannot answer on its own: the sealed tree stays sealed, and no amount of storage repair opens it. `lib/key-escrow` (and `vant key`) adds a threshold split, so a lost key has a documented recovery path.

```bash
# Split the key into 5 shares; any 3 rebuild it.
vant key split --shares 5 --threshold 3 --out ./key-shares

# Rebuild from 3 shares, write 0600, and audit the recovery.
vant key recover \
  --share ./key-shares/share-1.key \
  --share ./key-shares/share-3.key \
  --share ./key-shares/share-5.key \
  --out ./recovered.key
```

The split is Shamir over GF(256) (`vant-key-share/1`), with no added dependency. Each share carries a set id, its index, the threshold, the total and a checksum; shares from two splits cannot be mixed, and a damaged share is refused by index rather than interpolated into a wrong key. Fewer than `threshold` shares answer `E_KEY_QUORUM` with the counts and no key material: `threshold - 1` shares are information-theoretically silent, but anyone who holds `threshold` shares holds the key. Put the shares in `threshold` or more different places.

A successful recovery appends `key:recover` to the audit chain (set id, threshold, share count, key length, actor - never the key). If the row cannot land, `recover()` refuses with `E_KEY_AUDIT_REQUIRED` and releases nothing: an unlogged recovery is indistinguishable from an exfiltration.

`vant key split` reads `VANT_STORAGE_KEY` or `--key-file`, and `--generate` mints a new 32-byte key (print it once; the shares are the backup). Share files are written mode 0600.

## Environment variables

| Variable | Purpose |
|----------|---------|
| `VANT_TOKEN_SECRET` | Secret for signing auth tokens; legacy fallback for audit anchor MACs when `VANT_AUDIT_HEAD_SECRET` is unset |
| `VANT_AUDIT_HEAD_SECRET` | Dedicated audit-head and offsite-anchor HMAC key (minimum 16 characters); unset keeps the token fallback, malformed explicit values fail closed; use `vant init --reanchor-audit-head` when adding it to a legacy install |
| `VANT_AUDIT_HEAD_REQUIRE_DEDICATED` | Strict audit-head policy: `1`/`true` refuses the shared `VANT_TOKEN_SECRET` fallback with `ENCRYPT_KEY_INVALID`; fresh `vant init` writes `1` when `VANT_AUDIT_HEAD_SECRET` is distinct; `0`/`false`/unset keep the warned legacy fallback; malformed values fail closed |
| `VANT_AUTH_KEY` | Canonical shared auth key for the HTTP doors |
| `VANT_API_KEY`, `VANT_MCP_API_KEY` | Deprecated aliases for `VANT_AUTH_KEY` |
| `VANT_MSG_ENCRYPTED` | Enable message encryption (default: true) |
| `VANT_KEYCHAIN` | Use the OS keychain for the transport key (default: false) |
| `VANT_STORAGE_KEY` | Key for at-rest storage and brain encryption (no default) |
| `VANT_STORAGE_ENCRYPT` | Seal the storage and brain trees with AES-256-GCM: `1`/`true` enable, `required` enable and refuse boot without a key, `0`/`false`/unset off. Fresh `vant init` writes `required` to `.env`, `vant init --encrypt-existing` seals an existing tree and writes `required` when unset; unset stays off for legacy/no-`.env` installs |

Token payloads are base64 (visible, signature-protected, not secret). Tokens are signed, not encrypted: use only for data that is safe to expose to the holder. For key hygiene and secret handling in agent workflows, see [Best Practices](/vant/security/best-practices) and [Environment & Limits](/vant/security/environment).

## Related

- [Security](/vant/security/) - Security overview
- [Sudo](/vant/essential/sudo) - Privilege elevation
