---
version: 0.8.6
permalink: /security/dependency-admission
layout: default
title: Dependency Admission
nav_order: 142
description: What a new dependency must prove before it lands, the ledger row template, and the per-lane size budget the gate enforces.
---

# Dependency admission

`scripts/audit-deps.js` is the dependency ledger. The ledger records a decision after it was made. The admission gate makes a **new** dependency prove itself before it lands.

## Run the gate

```bash
npm run lint:deps -- --require-new
```

To grade a candidate manifest without touching the live tree:

```bash
node scripts/audit-deps.js --require-new --manifest path/to/package.json
```

The gate exits `0` when every new dependency has a complete ledger row and fits its lane budget. It exits `1` with a named failure otherwise, and `2` when the manifest cannot be read.

## The baseline

The 17 rows that existed when the gate landed are grandfathered. The gate skips them, so the current fleet passes unchanged. The check applies to every dependency added after that set.

A dependency that is declared but has **no** row still fails the full census, as it always did.

## Row template

A new row in the `LEDGER` object in `scripts/audit-deps.js` names five fields, plus three review fields:

| Field | What it answers |
|-------|-----------------|
| `lane` | Where the dep serves: `code`, `ci`, `config`, `peer` or `record`. |
| `license` | The licence the reviewer accepted. |
| `why` | The job the dep does, in one honest sentence. |
| `size` | The unpacked size, in bytes or as a `180 KB` / `2 MB` value. |
| `alternatives` | What you ruled out, and why. |
| `reviewedAt` | The date the reviewer accepted the dep, as `YYYY-MM-DD`. |
| `reviewedBy` | Who accepted it (a non-empty name). |
| `reviewBy` | The date the next review is due, as `YYYY-MM-DD`. It must be after `reviewedAt` and at most 180 days later (`MAX_REVIEW_DAYS`). |

```js
'example-dep': {
    lane: 'code',
    license: 'MIT',
    why: 'runtime dep: the one parser the format lane reads',
    size: '180 KB',
    alternatives: 'the in-tree parser cannot read this format; a hand-written one is larger than the dep',
    reviewedAt: '2026-12-27',
    reviewedBy: 'maintainer',
    reviewBy: '2027-06-25',
    note: 'the longer note the census prints',
},
```

The gate checks that the fields are present and that `size` fits the lane. It does not judge whether `why` or `alternatives` are true. A human reviewer does that. The gate stops a silent addition, not a dishonest sentence.

## Review clock

The offline census (`npm run lint:deps`) and `--require-new` enforce the review clock for every dependency outside the frozen baseline. A post-baseline row fails when:

- `reviewedAt`, `reviewBy` or `reviewedBy` is missing or empty;
- a date is not a real `YYYY-MM-DD` date;
- `reviewBy` is not after `reviewedAt`, or is more than 180 days after it;
- `reviewedAt` is in the future; or
- `reviewBy` has passed (the message names the days overdue).

Use `--now YYYY-MM-DD` to freeze the clock for a pin. The 17 baseline rows are grandfathered and carry no review fields.

## Provenance check

`--provenance-check` (also `npm run audit:deps:provenance`) grades only post-baseline dependencies. For each one it reads the resolved version from `package-lock.json`, fetches the registry packument (the registry is `VANT_DEPSTRUCT_REGISTRY`, default `https://registry.npmjs.org`), and fails when:

- the resolved version is absent from the packument;
- `dist.integrity` is missing or is not a readable `sha512-...` SRI digest;
- `dist.attestations` is missing, does not name SLSA provenance, is not under `/-/npm/v1/attestations/`, or its URL path does not name this exact package and version;
- `dist.signatures` is missing or an entry has no `keyid` or no valid base64 `sig`; when pinned registry keys are configured, no entry may verify an ECDSA P-256 SHA-256 signature over `${name}@${version}:${integrity}` with a pinned `keyid`; or
- the registry license disagrees with the `license` the ledger row declares.

When the packument passes, the check fetches the attestation bundle from the same configured registry and fails when:

- the response has no attestations array or no SLSA provenance entry matching the packument's predicate type;
- the DSSE envelope is not `application/vnd.in-toto+json` or its base64 payload is not a valid in-toto Statement;
- the statement subject does not name this package and version with a `sha512` digest equal to the hex digest of `dist.integrity`;
- the DSSE signature does not verify against the public key of the bundle signing certificate, or that certificate is missing or unparseable;
- the certificate issuer does not name Sigstore, the bundle has no transparency-log entry with `integratedTime`, or that time falls outside the certificate validity window.

This binds the attestation to the tarball digest and verifies the DSSE signature against the certificate in the bundle. By default it does **not** verify a Fulcio trust root: the output labels the trust chain unverified. Run `npm audit signatures` when full Sigstore trust-chain verification is required.

### Pinned Fulcio trust root (staged)

Set `VANT_DEPSTRUCT_TRUST_ROOT=/path/to/trusted_root.json` to require the pinned-chain check. The file must be a Sigstore `trusted_root.json`-shaped object with:

- non-empty `certificateAuthorities[]`, each with `certChain.certificates[]` entries whose base64 DER `rawBytes` parse to CA X.509 certificates and include at least one self-signed root; and
- a non-empty `tlogs[]` array where each entry has `logId.keyId` that equals the base64 SHA-256 of `publicKey.rawBytes` and a parseable public key in `publicKey.rawBytes`.

Optional `validFor` windows (`{start, end}` ISO timestamps) on a CA or a tlog `publicKey` are strict: a root, intermediate or tlog key outside its window at the transparency-log `integratedTime` fails. Malformed `validFor` values, a log ID that does not hash the public key, a missing file, unreadable JSON, or a malformed shape exits `2` (a tool fault, never a clean bill).

When the variable is set, the check builds the chain from the bundle's `x509CertificateChain` (or its `certificate` leaf), verifies each link with Node `X509Certificate.checkIssued()` and signature verification, checks every chain certificate is valid at the transparency-log `integratedTime`, and requires the chain to end at the exact SHA-256 fingerprint of a pinned root. It also requires every bundle tlog entry's `logId.keyId` to match a pinned `tlogs[].logId.keyId`. For each pinned tlog entry it verifies the Rekor inclusion proof: the RFC 6962 leaf hash of `canonicalizedBody`, the leaf index and tree size, the audit-path `hashes[]`, and the resulting root against `inclusionProof.rootHash` (failures are `provenance:tlog-inclusion`). It also verifies the signed checkpoint note (origin, tree size and root hash) against the proof and against the pinned tlog's `publicKey.rawBytes` using the `logId.keyId` key hint (failures are `provenance:tlog-checkpoint`). Tlog entries outside the pinned key's `validFor` window fail with `provenance:tlog-validity`. Self-signed bundle certificates, wrong roots, expired or missing intermediates, and unpinned tlog log IDs fail with `provenance:bundle-certificate`.

#### Staged trust-root and tlog-key rollover

Multiple `certificateAuthorities[]` roots and `tlogs[]` keys may be pinned in one file. To rotate without a flag day, set `VANT_DEPSTRUCT_TRUST_ROOT` to the new root and `VANT_DEPSTRUCT_TRUST_ROOT_PREVIOUS` to the previous root. Both files must parse strictly; both sets of roots, intermediates, tlog keys and `validFor` windows are enforced, so old and new bundles verify during the overlap. A previous root alone, an empty previous path, an unreadable or malformed previous file, a conflicting pinned registry keyid, or an expired previous window refuses (exit `2` for input faults; exit `1` when only expired pins remain). Remove `VANT_DEPSTRUCT_TRUST_ROOT_PREVIOUS` after the old certificates and log keys expire.

This remains staged, not full Sigstore/TUF verification: the Sigstore trust-root rollover is an explicit two-file pin, and separate pinned TUF metadata, persisted version-state checks and an explicit remote TUF metadata mirror are available beside it (below). Publisher identity pinning is available through `VANT_DEPSTRUCT_PUBLISHER_IDENTITIES`: a JSON object mapping package names to an expected bundle-certificate SAN URI/email (a string or array of up to 16). When set, every post-baseline dependency needs a pin and the verified bundle certificate `subjectAltName` must match one pinned identity exactly (`provenance:publisher`); an empty, malformed or empty-map value exits `2`. Without a pin, publisher identity remains unverified. This is an operator identity pin, not proof that a signed release is safe. With the trust-root variables unset, behavior is unchanged and output still labels the trust chain unverified.

### Pinned TUF root metadata (staged)

Set `VANT_DEPSTRUCT_TUF_ROOT=/path/to/tuf-root.json` to verify pinned TUF root metadata during `--provenance-check`. The file is a TUF root metadata object and must have the exact shape:

- `signed._type` is `"root"`, `signed.version` is a positive integer, and `signed.expires` is an ISO-8601 timestamp with a timezone;
- `signed.keys` maps each key id to `{ keytype: "ed25519", scheme: "ed25519", keyval: { public } }`, where `public` is a 64-character hex raw Ed25519 key (the TUF keyval form), a base64 raw 32-byte key, or a PEM/SPKI Ed25519 public key; non-Ed25519 or malformed keys fail with exit `2`;
- `signed.roles.root.keyids` is a non-empty list of distinct key ids present in `signed.keys`, and `signed.roles.root.threshold` is a positive integer no larger than that list; and
- `signatures` is an array of `{ keyid, sig }`; `sig` is a 128-character hex Ed25519 signature or a base64 64-byte signature over the UTF-8 bytes of the sorted-key canonical JSON encoding of `signed`.

The verifier counts each authorized key id at most once and requires at least `threshold` distinct valid Ed25519 signatures. Bad, unknown, duplicate and insufficient signatures fail with exit `1` and `provenance:tuf-root`. The root is also refused as expired when the check time is at or past `signed.expires` (use `--now YYYY-MM-DD` to pin the clock). Missing files, unreadable JSON and malformed metadata shapes are tool faults (exit `2`), never a clean bill.

For staged rotation, set `VANT_DEPSTRUCT_TUF_ROOT` to the new root metadata and `VANT_DEPSTRUCT_TUF_ROOT_PREVIOUS` to the previous root metadata. Both files must parse strictly and must not share a key id with different public keys. The previous root must itself be unexpired and satisfy its own threshold; the current `signed.version` must be strictly greater than the previous `signed.version` (rollback refused); and the current metadata must carry enough distinct valid signatures for both the current root role threshold and the previous root role threshold. Remove the previous pin after the overlap. A previous pin without a current pin, an empty path or a malformed previous file exits `2`; expiry, threshold, missing old-threshold signatures and rollback failures exit `1` with `provenance:tuf-root`.

The pinned root is the trust anchor. When the remote mirror variable below is set, the mirror may serve a bounded chain of newer root revisions; each revision must satisfy these same threshold, expiry, rollback and key-continuity rules before it is trusted, so an unauthenticated mirror cannot replace the pin.

On its own the pinned root does not verify timestamp/snapshot/targets roles or persist a version floor across runs beyond the explicit current+previous pin; pin those locally with the variables below.

### Pinned TUF update metadata and persisted version state (staged)

Set all three of `VANT_DEPSTRUCT_TUF_TIMESTAMP`, `VANT_DEPSTRUCT_TUF_SNAPSHOT` and `VANT_DEPSTRUCT_TUF_TARGETS` to local JSON metadata files beside `VANT_DEPSTRUCT_TUF_ROOT`. A partial set, a missing or malformed file, or a root without the matching `signed.roles.timestamp` / `snapshot` / `targets` role (with valid `keyids` and `threshold`) exits `2` as an input fault.

- Each metadata file has `signed._type` matching its role (`timestamp`, `snapshot` or `targets`), a positive integer `signed.version`, an ISO-8601 `signed.expires` with timezone, and `signatures` entries `{ keyid, sig }` (128-character hex or base64 64-byte Ed25519).
- Timestamp and snapshot `signed.meta` entries name a child file (`snapshot.json` for timestamp, `targets.json` for snapshot) with `version`, non-negative `length` and a 64-character hex `hashes.sha256`; targets carries a `signed.targets` object.
- Each role's signatures verify against the role keys and threshold declared in the verified root over the canonical sorted-key JSON of `signed`, and must be unexpired at the check time (`--now` freezes the clock).
- Chain bindings are exact: timestamp names the snapshot version, byte length and sha256 of the snapshot file; snapshot names the targets version, byte length and sha256 of the targets file. Signature, expiry, version, hash and length failures exit `1` with findings `provenance:tuf-timestamp`, `provenance:tuf-snapshot`, `provenance:tuf-targets` or `provenance:tuf-chain`.
- Targets metadata may declare `signed.delegations`; local delegated role files are read beside the targets file as `<role>.json` and verified with the same thresholds, expiry, path/hash delegation, succinct hash-bin routing and snapshot bindings described under Remote TUF metadata mirror.

Set `VANT_DEPSTRUCT_TUF_STATE=/path/to/tuf-state.json` to persist the highest verified version of each role across runs. The v2 file shape is `{ "schema": "vant.depstruct.tuf-state/2", "versions": { "root": n, "timestamp": n, "snapshot": n, "targets": n }, "delegated": { "<role>": n }, "updatedAt": "..." }`; legacy `vant.depstruct.tuf-state/1` files without `delegated` are accepted and upgraded when a version changes. It may be absent on the first run and is created atomically (temp file + rename, parent directory created) only after every configured check passes. An existing file that is unreadable, malformed, has the wrong schema, an unknown role, a bad delegated role name or a non-positive version exits `2` and is never overwritten. A presented version lower than the persisted floor for that top-level or delegated role fails with exit `1` finding `provenance:tuf-rollback`; an equal version is allowed for idempotent reruns. Root-only pins also enforce and update the `root` floor while preserving any other stored role versions.

This verifies pinned local update metadata and a persisted version floor; use the remote mirror variable below instead when metadata comes over the network. Publisher identity pinning applies to the bundle check above, not to TUF metadata. When the TUF variables are unset, behavior is unchanged and no TUF claim is printed.

### Remote TUF metadata mirror

Set `VANT_DEPSTRUCT_TUF_MIRROR` to a base URL to fetch the root rotation chain, the three update metadata files, any delegated role files and, when `VANT_DEPSTRUCT_TUF_TARGETS_DIR` is set, verified target artifacts over the network instead of reading local update files. `VANT_DEPSTRUCT_TUF_ROOT` (and optional `VANT_DEPSTRUCT_TUF_ROOT_PREVIOUS`) remains the pinned trust anchor. Local `VANT_DEPSTRUCT_TUF_TIMESTAMP` / `_SNAPSHOT` / `_TARGETS` pins and `VANT_DEPSTRUCT_TUF_MIRROR` are mutually exclusive; setting both, or setting the mirror without a root, exits `2`. The conditional cache variable below and `VANT_DEPSTRUCT_TUF_TARGETS_DIR` require the mirror lane; setting either without `VANT_DEPSTRUCT_TUF_MIRROR`, or setting it empty, exits `2`.

```bash
export VANT_DEPSTRUCT_TUF_ROOT=/path/to/root.json
export VANT_DEPSTRUCT_TUF_MIRROR=https://mirror.example/tuf/
export VANT_DEPSTRUCT_TUF_STATE=/path/to/tuf-state.json
export VANT_DEPSTRUCT_TUF_CACHE=/path/to/tuf-cache.json
node scripts/audit-deps.js --provenance-check
```

- After the root rotation chain is confirmed against the pinned root (see Root rotation below), the mirror fetches `<base>/timestamp.json`, then `<base>/snapshot.json`, then `<base>/targets.json` (the base path always ends in `/`), then every `<base>/<role>.json` named by a targets delegation. Each file is capped at 1 MiB and the request timeout defaults to 10 s; `VANT_DEPSTRUCT_TUF_MIRROR_TIMEOUT_MS` overrides it only as an integer from 100 to 60000 (a malformed value exits `2`).
- URL rules: `https` is required except on loopback hosts (`localhost`, `*.localhost`, `127.0.0.0/8`, `[::1]`), where plain `http` is allowed for local mirrors and tests. Credentials, query strings and fragments refuse; private, link-local, metadata and other non-routable IP literals refuse. The URL preflight does not resolve DNS; an operator-supplied public hostname that resolves to an internal address is a DNS/firewall concern, not blocked here.
- Redirects are refused (any 3xx other than a valid cached 304 is a tool fault); non-200 answers, aborted or oversized responses, hung requests and missing or malformed metadata files are tool faults (exit `2`), never a clean bill.
- Root rotation: starting at the pinned root version + 1, the mirror may serve `<base>/<n>.root.json` revisions sequentially; when the first revision file is absent it tries `<base>/root.json` once (a same-version `root.json` is a no-op, a lower version refuses). Every candidate must parse, be unexpired at the check time, carry a strictly greater version, satisfy both its own root threshold and the previous trusted root threshold, avoid conflicting public keys under a shared keyid, and match the versioned filename it was served under. At most 32 root revisions are followed; a further revision refuses. Failures exit `1` with `provenance:tuf-root`, the final accepted root verifies the update metadata, and the `VANT_DEPSTRUCT_TUF_STATE` root floor applies to the final accepted version.
- Delegated targets roles: targets metadata may carry `signed.delegations` with `keys`, `roles` and/or `succinct_roles` (unknown fields refuse with exit `2`). Each explicit role has a unique safe name (not a top-level TUF role), distinct authorized keyids, a positive threshold no larger than its keyids, and exactly one of `paths` (relative path patterns with `*`/`?` wildcards) or `path_hash_prefixes` (64-character hex sha256 prefixes). Succinct roles follow TAP 15: `keyids`, `threshold`, `bit_length` from 1 to 32 and a safe `name_prefix`; bin names are `<name_prefix>-<zero-padded hex bin>`, bins named by snapshot `signed.meta` are loaded, and every target listed by a bin must hash (first `bit_length` bits of the SHA-256 of the target path) to that exact bin. The chain is capped at 64 roles total and 8 levels of nesting. Each role file is a signed targets metadata verified against the parent delegation keys/threshold, unexpired at the check time, and required to be named by snapshot `signed.meta` with exact version, byte length and sha256. Every target listed by an explicit role must match that role's paths or hash prefixes. Signature, expiry, path, bin-routing and snapshot-chain failures exit `1` with `provenance:tuf-delegation` or `provenance:tuf-chain`; malformed delegation blocks and missing role files exit `2`, while `succinct_roles` with no bin metadata named in snapshot exits `1` with `provenance:tuf-delegation`.
- Target artifacts: set `VANT_DEPSTRUCT_TUF_TARGETS_DIR=/path/to/dir` to fetch every target named by the verified targets metadata and verified delegated/succinct roles after metadata verification passes. Target URLs must stay under the mirror base, paths must be relative without `.`, `..`, absolute, drive, backslash, query or fragment components, parent symlinks are refused, each target is capped at 16 MiB (64 targets and 64 MiB total declared), and its declared length plus every declared sha256/sha384/sha512 digest must match before an atomic temp-file rename writes it with mode `0600`. Length/hash mismatches fail verification (`provenance:tuf-target`, exit `1`) and write no file for that target; fetch, path, symlink or write faults exit `2`. Target artifacts are not part of the conditional metadata cache.
- Verification is the same as the local lane: the pinned root threshold/expiry/rollover and rotation chain, timestamp/snapshot/targets role thresholds and expiry, exact version/hash/length chain bindings, delegated role and succinct bin checks, target artifact length/hash checks when configured, and the `VANT_DEPSTRUCT_TUF_STATE` top-level plus delegated version floors. Signature, expiry, delegation, chain, target or rollback failures exit `1` with the existing `provenance:tuf-*` findings; the state file is written atomically only after every check passes.
- Conditional cache: set `VANT_DEPSTRUCT_TUF_CACHE=/path/to/tuf-cache.json` to persist `ETag` / `Last-Modified` validators and fetched bodies per mirror URL in a `vant.depstruct.tuf-http-cache/1` JSON file. Later runs send `If-None-Match` / `If-Modified-Since`; an HTTP `304` is accepted only when that conditional request carried a cached body, and the cached bytes pass the full signature, chain, delegation and version-floor checks without skipping any verification. A `304` without a conditional cached request refuses. The cache file is capped at 256 entries, 8 MiB total and 1 MiB per body, may be absent on the first run, is written atomically only after a clean pass, and an unreadable, oversized or malformed cache exits `2` and is never overwritten. Cached bodies are never accepted without re-verification, so tampering or replay is refused by the same checks.
- The legend reports `remote TUF timestamp/snapshot/targets metadata fetched from mirror + hash/length chain verified`, adds `remote rotation vN→vM verified`, `<count> delegated targets role(s) verified` and `<count> TUF target artifact(s) fetched + length/hash verified` when they apply, and reports `publisher identity pins enforced for new deps` when `VANT_DEPSTRUCT_PUBLISHER_IDENTITIES` is set; on failure the summary names the failure.

This is a bounded TUF metadata/target client for pinned dependency updates, not a general TUF client. Succinct bins are limited to those named in the signed snapshot metadata, metadata URLs are fixed names rather than arbitrary paths, root rotations are capped at 32, delegation depth at 8, roles at 64, target artifacts at 64 files/16 MiB each/64 MiB total, and target artifacts are only fetched from the verified mirror lane. Delegated role versions are stored in the v2 state file beside the four top-level role floors. Publisher identity pinning is an exact SAN URI/email match when configured; unconfigured publisher identity and the safety of a signed release remain outside the gate.

### Pinned registry integrity keys

By default `dist.signatures` is shape-checked only and the output labels registry keys unverified. Pin npm registry ECDSA P-256 public keys in either place:

- `VANT_DEPSTRUCT_REGISTRY_KEYS`: a JSON object mapping `keyid` to a PEM public key or base64 DER SPKI public key (an array of `{keyid, key}` entries is also accepted); or
- `registryKeys` in the trusted-root JSON, using the same object/array shape. Env and trust-root keys are merged; the same `keyid` must carry the same key or the run exits `2`.

With pinned keys active, at least one `dist.signatures` entry must verify an ECDSA P-256 SHA-256 signature (DER or IEEE P1363 base64) over the UTF-8 string `${name}@${version}:${integrity}`, using the public key for its `keyid`. Rotation uses multiple keyids in the keyring; unknown keyids, wrong keys and tampered integrity fail with `provenance:signature`. The keyring is fail-closed: empty, malformed JSON, empty map, invalid keyid, non-P-256 key or conflicting duplicate exits `2`.

Exit codes: `0` pass, `1` verification failure, `2` registry or input fault (including a missing or malformed trust-root, previous-root or registry-keyring input; a tool fault, never a clean bill). With zero post-baseline dependencies the check exits `0` and makes no registry call (unless a configured trust-root/keyring input fails validation, which exits `2`). CI runs it in the `audit-dev` job.

## Size budget

A dependency that ships in the artifact gets the tightest leash.

| Lane | Budget |
|------|--------|
| `code` | 1 MiB |
| `ci` | 4 MiB |
| `config` | 1 MiB |
| `peer` | 512 KiB |
| `record` | 512 KiB |

A 2 MB dependency on the `code` lane fails. A CI tool that never enters the artifact may be larger.

## What this gate is not

- The offline census (`npm run lint:deps`) does not fetch the registry. Licence, size and maintenance declarations are checked for presence and plausibility there; `--provenance-check` is the separate registry lane, and it checks integrity-bound bundle structure, DSSE signature math against the bundle certificate, and certificate/time consistency. With `VANT_DEPSTRUCT_TRUST_ROOT` set it also verifies the leaf chain to an exact pinned Fulcio root and verifies each pinned tlog entry's Rekor inclusion proof and signed checkpoint against the pinned tlog public key; `VANT_DEPSTRUCT_TRUST_ROOT_PREVIOUS` stages current + previous pin rollover, and pinned registry keys verify `dist.signatures`. `VANT_DEPSTRUCT_TUF_ROOT` (and optional `VANT_DEPSTRUCT_TUF_ROOT_PREVIOUS`) verifies pinned TUF root metadata threshold signatures, expiry and an explicit two-file rollover with rollback version checking; `VANT_DEPSTRUCT_TUF_TIMESTAMP` / `VANT_DEPSTRUCT_TUF_SNAPSHOT` / `VANT_DEPSTRUCT_TUF_TARGETS` verify pinned local update metadata role thresholds, expiry and version/hash/length chain bindings; `VANT_DEPSTRUCT_TUF_MIRROR` fetches a bounded sequential root rotation chain, the three update files and delegated targets role files from a bounded HTTPS (or loopback HTTP) mirror and verifies them through the same pinned-root, delegation and chain checks; `VANT_DEPSTRUCT_TUF_CACHE` adds conditional ETag/Last-Modified requests whose cached bytes pass the same verification; and `VANT_DEPSTRUCT_TUF_STATE` persists the verified top-level and delegated version floors across runs so a lower version is refused; `VANT_DEPSTRUCT_TUF_TARGETS_DIR` fetches and length/hash-verifies target artifacts from the verified mirror; and `VANT_DEPSTRUCT_PUBLISHER_IDENTITIES` pins the bundle certificate SAN URI/email per new dependency. Without a publisher pin, publisher identity is unverified. Run `npm audit signatures` when you need full Sigstore trust-chain verification.
- It does not replace `npm audit`. The shipped and dev-chain advisories are separate lanes (`npm run audit:dev`).
- It does not block a dependency that already has a row. Changing a row is a reviewed diff, not a gate event. The review clock only forces a periodic re-review of a post-baseline row; it cannot prove the publisher stayed honest between reviews.

The pins are in `tests/dep-admission.test.js`, `tests/known-gap-dep-review-clock.test.js`, `tests/known-gap-dep-tuf-remote.test.js`, `tests/known-gap-dep-tuf-rotation.test.js`, `tests/known-gap-dep-tuf-complete.test.js` and `tests/audit-deps-dev.test.js`.
