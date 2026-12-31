#!/usr/bin/env node
/**
 * audit-deps.js — depstruct, the dependency ledger census (wave 19.31).
 *
 * Vant basically never adds dependencies. This lane makes that a CHECK
 * instead of a vibe: the ledger below is the only door a dependency can
 * ride through (the audit-locks.js GLOBAL_KINDS pattern applied to
 * package.json). Every declared dep must (1) carry a ledger row naming
 * its lane and an honest note, (2) show real evidence of that lane in
 * the tree, (3) ride the family pin the compliance map records, and
 * (4) resolve in package-lock.json (npm ci reproducibility). The census
 * runs fully offline — no registry, no sockets, files on disk only.
 *
 * THE LEDGER IS THE LAW: a dep absent from it is a typed FAIL ("not in
 * the dependency ledger"); a ledger row for a dropped dep is likewise a
 * FAIL (retire the row in the same change). gistory-sync gets its own
 * guard: it is built in dhaupin/gistory but PRE-NPM (the tag-driven
 * registry ladder, packs/README.md), so a declared 404 would break
 * `npm ci` for every consumer — declaring it here fails typed.
 *
 * Evidence classes the scanner admits (occurrence with its class):
 *   code    — require()/import of the package in lib/, bin/, scripts/, tests/
 *   cli     — npx invocation or @pin mention in package.json scripts,
 *             .github/workflows, or spawn argv in scripts/
 *   config  — consumed by root config: eslint.config.mjs, poststruct.config.js,
 *             govstruct.config.json
 *   ledger  — recorded in packs/README.md or govstruct/compliance/vant.json
 * A dep needs evidence AUTHORIZED BY ITS LANE (code lanes want code/cli,
 * ci lanes want cli, record lanes want the ledger recording them). Zero
 * evidence of any class is a FAIL: an unwired dependency is a finding,
 * never a silent green.
 *
 * Electronic boundaries honored: the web flavors are self-contained
 * pods (the one-way boundary) — the scanner READS the web flavors'
 * manifests only to register where a family member actually lives
 * (prestruct is web/home's own dep), never as root evidence.
 *
 * The compliance-map cross-check is the govstruct hook (this row's):
 * every lane named in govstruct/compliance/vant.json must resolve —
 * npm run X to a real script, npx <dep> to a declared dependency, and
 * node <path> to a real file — so the evidence map cannot drift from
 * the tree it claims to describe.
 *
 * Shape contract (the stamp's --json consumer, kit's parseDepsFeed):
 *   { schema: 1, source: 'depstruct', version: 'depstruct-census/1',
 *     generatedAt, counts: { fail, warn, info, deps, ledger },
 *     findings: [{ id, page?, level: 'fail'|'warn'|'info', message }] }
 * Exit 1 iff any FAIL finding — exit 1 is a VERDICT (the census judged
 * and found), not a tool fault; anything but schema-1-shaped output on
 * a stamp run is an absence.
 *
 * THE DEV CHAIN (vant#540). `npm audit --omit=dev` audits what SHIPS. What
 * BUILDS it — the toolchain that runs with repo credentials and rewrites the
 * artifact — was the one surface nobody audited. `--dev` closes that: it runs
 * (or reads) an audit at `moderate`, splits the rows into SHIPPED and
 * DEV-ONLY by the lockfile's `dev` markers, and REPORTS the dev rows. It is a
 * census, not a wall: the default exit is 0, and `--strict` turns a dev
 * advisory into exit 1 so a pin can prove the lane catches a real one.
 *
 * `--provenance <name>` and `--provenance-from <prev-package.json>` print the
 * provenance of a (new) dep: licence, publish age, maintainer count and
 * repository, straight from the registry packument. Informational — it never
 * changes the exit code; a registry that cannot answer says so instead.
 *
 * DEP ADMISSION (vant#541). The ledger records the decision AFTER it was
 * made. `--require-new` makes a NEW dependency prove itself BEFORE it lands:
 * every dep outside the frozen 17-row baseline must carry `lane`, `license`,
 * `why`, `size` and `alternatives`, and its declared size must fit the lane
 * budget. The baseline rows are grandfathered, so the existing fleet passes
 * unchanged. `--manifest <package.json>` grades a candidate manifest (the
 * test seam and a PR's merge result) without touching the live tree.
 *
 * Usage: node scripts/audit-deps.js [--json] [--probe <name>] [--require-new]
 *        node scripts/audit-deps.js --require-new --manifest <package.json> [--json]
 *        node scripts/audit-deps.js --dev [--audit-file <npm-audit.json>] [--strict] [--json]
 *        node scripts/audit-deps.js --provenance <name[@version]>
 *        node scripts/audit-deps.js --provenance-from <previous-package.json>
 *        node scripts/audit-deps.js --provenance-check [--json]
 *        node scripts/audit-deps.js [--now YYYY-MM-DD]
 *   (no flags: the full census; --json: the stamp emit; --probe: the
 *   pickup handler, one dep graded through the same verdict math;
 *   --require-new: the admission gate over new deps only)
 *
 * REVIEW CLOCK AND PROVENANCE (known-gaps wave). Baseline rows are
 * grandfathered; anything declared AFTER the frozen 17-row baseline must
 * also carry review metadata in its LEDGER row and pass the provenance
 * check:
 *   reviewedAt  YYYY-MM-DD the reviewer accepted the dep
 *   reviewedBy  who accepted it (non-empty string)
 *   reviewBy    YYYY-MM-DD the next review is due (after reviewedAt and at
 *               most MAX_REVIEW_DAYS=180 days later)
 * The offline census (and --require-new) fails a post-baseline dep whose
 * metadata is missing/malformed or whose reviewBy has passed (--now freezes
 * the clock for pins). `--provenance-check` asks the registry packument for
 * each post-baseline dep's resolved version and requires dist.integrity,
 * well-shaped dist.signatures, a SLSA provenance dist.attestations entry and a
 * license match against the ledger row. It then fetches the attestation bundle
 * from the configured registry and binds the in-toto subject name/version and
 * sha512 digest to dist.integrity, verifies the DSSE payload signature against
 * the bundle certificate public key, and checks the certificate issuer and
 * transparency-log integratedTime consistency. When
 * VANT_DEPSTRUCT_TRUST_ROOT points to a pinned Sigstore trusted_root.json-shaped
 * file, the leaf certificate must also chain through the bundle/pinned
 * intermediates to an exact pinned Fulcio root at the transparency-log time,
 * and each tlog entry logId must match a pinned tlog, whose Rekor inclusion
 * proof and signed checkpoint also verify against that pinned tlog key. A
 * staged rollover may pin a previous trusted root beside the current one via
 * VANT_DEPSTRUCT_TRUST_ROOT_PREVIOUS while root and tlog validFor windows are
 * enforced. When registry integrity keys are pinned (VANT_DEPSTRUCT_REGISTRY_KEYS
 * or trusted-root registryKeys), dist.signatures must verify an ECDSA P-256
 * SHA-256 signature over "name@version:integrity" with a pinned keyid. Pinned
 * TUF root metadata (VANT_DEPSTRUCT_TUF_ROOT, plus VANT_DEPSTRUCT_TUF_ROOT_PREVIOUS
 * for staged rollover) verifies Ed25519 threshold signatures over the canonical
 * `signed` object, the root expiry, and an explicit current+previous rotation
 * (previous root self threshold/expiry, strictly greater version, old+new
 * thresholds). Pinned local TUF update metadata
 * (VANT_DEPSTRUCT_TUF_TIMESTAMP / VANT_DEPSTRUCT_TUF_SNAPSHOT /
 * VANT_DEPSTRUCT_TUF_TARGETS) verifies each role's threshold signatures against
 * the verified root, expiry, version and hash/length chain bindings, and
 * VANT_DEPSTRUCT_TUF_STATE persists the highest verified root/timestamp/
 * snapshot/targets and delegated role versions across runs so a lower version
 * is refused as a rollback. Setting VANT_DEPSTRUCT_TUF_MIRROR fetches
 * timestamp.json, snapshot.json and targets.json (plus explicit and succinct
 * hash-bin delegated role files and a bounded sequential root rotation chain
 * 2.root.json or a root.json fallback) from a bounded mirror (HTTPS, or HTTP
 * only on loopback; redirects refused); every root revision must satisfy
 * old+new thresholds, expiry and strictly forward versions, delegated roles
 * must satisfy their path/hash or hash-bin delegation and snapshot binding,
 * and VANT_DEPSTRUCT_TUF_CACHE enables optional ETag/Last-Modified conditional
 * requests whose cached bytes pass the same signature, chain and version-floor
 * checks. VANT_DEPSTRUCT_TUF_TARGETS_DIR fetches and length/hash-verifies
 * target artifacts from the verified mirror. VANT_DEPSTRUCT_PUBLISHER_IDENTITIES
 * pins the bundle certificate SAN URI/email per new dependency. Without a
 * publisher pin, publisher identity remains unverified. Without the trust-root
 * env the pinned chain and tlog proof checks are skipped and clearly labelled
 * unverified. It makes NO registry call (and exits 0) when there are zero
 * post-baseline deps after validating any configured pin inputs.
 */

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const asJson = process.argv.includes('--json');
const devMode = process.argv.includes('--dev');
const strict = process.argv.includes('--strict');
const requireNew = process.argv.includes('--require-new');
// Registry seam: the default is the public packument API; a test points it
// at a local server so the provenance lane grades offline.
const REGISTRY = (process.env.VANT_DEPSTRUCT_REGISTRY || 'https://registry.npmjs.org').replace(/\/+$/, '');

// ---- the ledger (the law) ----
// lane: 'code'  — required by pod code at runtime
//       'ci'    — runs/arms a CI or gate lane (workflows, npm scripts, stamps)
//       'config'— consumed by root toolchain config (eslint.config.mjs et al)
//       'peer'  — peer support for a consumer above (stated where)
//       'record'- recorded by a ledger surface (packs/README.md), no lane
const LEDGER = {
    'jsqr': {
        lane: 'code',
        note: 'runtime dep: real symbology READ in lib/carriers.js (qr marks from pixels, never trusts a local render)',
    },
    'qrcode-generator': {
        lane: 'code',
        note: 'runtime dep: real symbology RENDER in lib/carriers.js (the pure-JS qr lane: two packages, render + read, nothing else)',
    },
    'yaml': {
        lane: 'code',
        note: 'runtime dep: brain-file YAML format support in lib/format.js + bin/load.js (the .yaml/.yml brain extensions)',
    },
    '@typescript-eslint/eslint-plugin': {
        lane: 'config',
        note: 'the TS-tree lint teeth for web/**/*.{ts,tsx} in the root eslint.config.mjs block (lint:web lane)',
    },
    '@typescript-eslint/parser': {
        lane: 'config',
        note: 'the TS parser for the same override; the web flavors typecheck with their own TS (dashboard 7.0.2), this root pin backs the parser',
    },
    'crashtest': {
        lane: 'ci',
        note: 'the packs floor: contract table + real-harness run root (test.yml crashtest job; test:crashtest; struct-feed rows)',
    },
    'eslint': {
        lane: 'config',
        note: 'the pod linter: lint, lint:fix, lint:web over the root eslint.config.mjs contract',
    },
    '@eslint/js': {
        lane: 'config',
        note: 'the recommended ruleset eslint.config.mjs spreads (eslint 10 flat config; eslint 8 folded it into the binary)',
    },
    'eslint-plugin-react-hooks': {
        lane: 'config',
        note: 'hooks lint teeth in the same TS override (react frontends under web/**)',
    },
    'eyestruct': {
        lane: 'ci',
        note: 'the vision battery: npx eyestruct gate (browserless) in test.yml + test:eyes + struct-feed row',
    },
    'govstruct': {
        lane: 'ci',
        note: 'the governance layer: the offline identity gate (lint && check && surface --verify && doctor) in test.yml + the compliance map this census cross-checks. The 1.2.0 hold is lifted: the cut refuses a zero-pack `check` with E_NO_PACKS, so this tree now carries the scaffolded check-profile packs (env-shapes, floor-shapes, pin-shapes, version-shapes) under packs/public/, plus lane-shapes (the gate flags against the real CI lanes). version-shapes is scoped to declared workspaces, because vant declares none and its web apps carry their own version (ADR 0006); every pack answers zero findings on this tree.',
    },
    'monoforge': {
        lane: 'record',
        note: 'the factory: pins the fleet DNA (mint-time doctor is a mint-time instrument, wired into NO lane over this living tree — the wave-19.29 decision, packs/README)',
    },
    'gamestruct': {
        lane: 'code',
        note: 'the game-agent lane: lib/adapters/synmergia.js + synmergia-leisure.js load its reference DoorClient/pursueOne (gamestruct/adapters/vant, SPEC N25) and fold the door wire with doorNodes (gamestruct/adapters/synmergia); vant injects its own SSRF wall as the client fetch (vant#360)',
    },
    'memstruct': {
        lane: 'code',
        note: 'the memory interchange: lib/adapters/memstruct.js imports it opportunistically (lint parity, vant#354); the store export never requires it, so a consumer without it still runs',
    },
    'packstruct': {
        lane: 'ci',
        note: 'the pack author-time gate: packs:lint (--deep) + packs:audit §7 conformance in test.yml + struct-feed row',
    },
    'poststruct': {
        lane: 'ci',
        note: 'the shipped audit: npx poststruct audit web/home/dist in test.yml + poststruct.config.js + the struct-feed poststruct row',
    },
    '@creadev.org/tasks': {
        lane: 'ci',
        license: 'MIT',
        why: 'the task store: labs/tasks/ (one table per lane) replaced the single labs/TASKS.md table on 2026-12-31 (T1265). The CI lane runs `check labs/tasks --strict` so the rows keep their column order, status vocabulary, dates, links and key uniqueness; the slot id family it mints is what stops two agents in two clones choosing the same key. Invoked by the resolved dist path, never through the npm bin symlink: v0.5.0\'s `invokedDirectly()` matches `cli.js` against argv[1], so a bin symlink is a silent no-op (exit 0, no output) - a green gate that cannot fail',
        size: '423 KB',
        alternatives: 'the incumbent (labs/TASKS.md + scripts/task-ids.js) is a single file: every branch that adds a row rewrites the same lines, and its allocator is serial, so two clones compute the same `highest + 1`. Rejected hand-rolling a lane split in scripts/task-ids.js (that is a store, with a grammar and a migration, and this tree already carries one); rejected a JSON ledger (a table diff reads better in review than a 265-row JSON blob)',
        reviewedAt: '2026-12-31',
        reviewedBy: 'CreadevOrg',
        reviewBy: '2027-06-28',
    },
    'typescript': {
        lane: 'peer',
        note: 'peer support for @typescript-eslint/parser (its peer range wants typescript present); the web flavors carry and run their own TS pictorially pinned in their manifests',
    },
};

// ---- dependency admission (vant#541) ----
// The 17 rows that existed when the gate landed. Grandfathered: the admission
// template is enforced for anything added AFTER this set, so the fleet passes
// unchanged and a new dep cannot ride an old-style two-field row.
const LEDGER_BASELINE = Object.freeze(new Set([
    'jsqr', 'qrcode-generator', 'yaml',
    '@typescript-eslint/eslint-plugin', '@typescript-eslint/parser',
    'crashtest', 'eslint', '@eslint/js', 'eslint-plugin-react-hooks',
    'eyestruct', 'govstruct', 'monoforge', 'gamestruct', 'memstruct',
    'packstruct', 'poststruct', 'typescript',
]));

// Every NEW dependency names these. `alternatives` is deliberately prose: the
// reviewer's question is "what did you rule out, and why", not a schema field.
const NEW_DEP_FIELDS = Object.freeze(['lane', 'license', 'why', 'size', 'alternatives']);

// The review clock for new dependencies. Baseline rows are grandfathered; a
// row outside LEDGER_BASELINE names who reviewed it, when, and when the next
// review is due. The window is capped so a row cannot declare a review date
// years away and opt out of the clock.
const DAY_MS = 86400000;
const MAX_REVIEW_DAYS = 180;
const REVIEW_FIELDS = Object.freeze(['reviewedAt', 'reviewBy', 'reviewedBy']);

/** Strict YYYY-MM-DD -> UTC midnight milliseconds, or null when unreadable. */
function parseDay(value) {
    if (typeof value !== 'string') return null;
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
    if (!m) return null;
    const y = Number(m[1]);
    const mo = Number(m[2]);
    const d = Number(m[3]);
    const ms = Date.UTC(y, mo - 1, d);
    const dt = new Date(ms);
    if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
    return ms;
}

/**
 * Grade one post-baseline ledger row's review metadata. Pure: `opts.nowMs`
 * lets a pin freeze the clock; the default is the wall clock. Baseline rows
 * are skipped by the callers, never by this function.
 *
 * @returns {{ok: boolean, problems: string[]}}
 */
function checkDepReview(name, row, opts = {}) {
    const problems = [];
    if (!row || typeof row !== 'object') {
        return { ok: false, problems: [`"${name}" has no ledger row to carry review metadata`] };
    }
    const missing = REVIEW_FIELDS.filter((field) => {
        const v = row[field];
        return v == null || (typeof v === 'string' && !v.trim());
    });
    if (missing.length) {
        problems.push(`"${name}" ledger row is missing ${missing.join(', ')} — every new dependency names reviewedAt (date), reviewedBy (reviewer) and reviewBy (next review date)`);
    }
    if (row.reviewedBy != null && typeof row.reviewedBy !== 'string') {
        problems.push(`"${name}" reviewedBy must be the reviewer's name (a string)`);
    }
    const reviewedAt = parseDay(row.reviewedAt);
    const reviewBy = parseDay(row.reviewBy);
    if (row.reviewedAt != null && String(row.reviewedAt).trim() && reviewedAt === null) {
        problems.push(`"${name}" reviewedAt "${row.reviewedAt}" is not a YYYY-MM-DD date`);
    }
    if (row.reviewBy != null && String(row.reviewBy).trim() && reviewBy === null) {
        problems.push(`"${name}" reviewBy "${row.reviewBy}" is not a YYYY-MM-DD date`);
    }
    if (reviewedAt !== null && reviewBy !== null) {
        if (reviewBy <= reviewedAt) {
            problems.push(`"${name}" reviewBy ${row.reviewBy} must be after reviewedAt ${row.reviewedAt}`);
        } else if (reviewBy - reviewedAt > MAX_REVIEW_DAYS * DAY_MS) {
            const days = Math.round((reviewBy - reviewedAt) / DAY_MS);
            problems.push(`"${name}" review window is ${days} days — the clock allows at most ${MAX_REVIEW_DAYS} days between reviewedAt and reviewBy`);
        }
        const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
        const t = new Date(nowMs);
        const todayMs = Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate());
        if (reviewedAt > todayMs) {
            problems.push(`"${name}" reviewedAt ${row.reviewedAt} is in the future — a review cannot predate the clock`);
        }
        if (todayMs > reviewBy) {
            const daysOver = Math.round((todayMs - reviewBy) / DAY_MS);
            problems.push(`"${name}" dependency review is overdue by ${daysOver} day(s): reviewBy ${row.reviewBy} has passed — re-review and move reviewedAt/reviewBy forward`);
        }
    }
    return { ok: problems.length === 0, problems };
}

const SLSA_PREDICATE_RE = /^https:\/\/slsa\.dev\/provenance\/v\d+(?:\.\d+)?$/;
const ATTESTATION_PATH_PREFIX = '/-/npm/v1/attestations/';
const DSSE_PAYLOAD_TYPE = 'application/vnd.in-toto+json';

function isPlainObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** Strict standard-base64 decode: returns a non-empty Buffer or null. */
function decodeBase64Strict(value) {
    if (typeof value !== 'string' || !value || value.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return null;
    const buf = Buffer.from(value, 'base64');
    return buf.length ? buf : null;
}

/** Parse an SRI integrity string; return the first recognized algorithm token. */
function parseIntegrity(value) {
    if (typeof value !== 'string') return null;
    for (const token of value.trim().split(/\s+/)) {
        const m = /^(sha512|sha384|sha256)-([A-Za-z0-9+/]+={0,2})$/i.exec(token);
        if (!m) continue;
        const alg = m[1].toLowerCase();
        const bytes = decodeBase64Strict(m[2]);
        if (!bytes) continue;
        const want = alg === 'sha512' ? 64 : alg === 'sha384' ? 48 : 32;
        if (bytes.length !== want) continue;
        return { alg, hex: bytes.toString('hex'), base64: m[2] };
    }
    return null;
}

/**
 * Read the provenance-bearing attestation descriptor in either the real npm
 * shape `{ url, provenance: { predicateType } }` or the older URL-keyed map.
 * The returned path must stay under the registry's attestation route and name
 * this exact package@version.
 */
function attestationEntryInfo(name, version, att) {
    if (!isPlainObject(att)) return { ok: false, message: 'dist.attestations is not an object' };
    let url = '';
    let predicateType = '';
    if (typeof att.url === 'string' && att.url.trim()) {
        url = att.url.trim();
        if (isPlainObject(att.provenance) && typeof att.provenance.predicateType === 'string') {
            predicateType = att.provenance.predicateType.trim();
        }
    } else {
        for (const [key, val] of Object.entries(att)) {
            if (!isPlainObject(val) || typeof val.predicateType !== 'string') continue;
            if (key.startsWith('http://') || key.startsWith('https://') || key.startsWith(ATTESTATION_PATH_PREFIX)) {
                url = key;
                predicateType = val.predicateType.trim();
                break;
            }
        }
    }
    if (!url) return { ok: false, message: 'dist.attestations carries no attestation URL' };
    let path;
    try {
        path = new URL(url, 'https://registry.invalid').pathname;
    } catch (e) {
        return { ok: false, message: 'dist.attestations URL is not parseable' };
    }
    if (!path.startsWith(ATTESTATION_PATH_PREFIX)) {
        return { ok: false, message: `dist.attestations URL path "${path}" is not under ${ATTESTATION_PATH_PREFIX}` };
    }
    let tail;
    try {
        tail = decodeURIComponent(path.slice(ATTESTATION_PATH_PREFIX.length));
    } catch (e) {
        tail = '';
    }
    if (tail !== `${name}@${version}`) {
        return { ok: false, message: `dist.attestations URL path does not name ${name}@${version}` };
    }
    if (!SLSA_PREDICATE_RE.test(predicateType)) {
        return { ok: false, message: `dist.attestations does not name SLSA provenance (got "${predicateType || 'missing'}")` };
    }
    return { ok: true, path, predicateType };
}

function subjectNameMatches(subjectName, name, version) {
    if (typeof subjectName !== 'string') return false;
    if (subjectName === `${name}@${version}`) return true;
    if (!subjectName.startsWith('pkg:npm/')) return false;
    const raw = subjectName.slice('pkg:npm/'.length);
    const at = raw.lastIndexOf('@');
    if (at <= 0) return false;
    let pkg = raw.slice(0, at);
    const ver = raw.slice(at + 1);
    try {
        pkg = decodeURIComponent(pkg);
    } catch (e) {
        return false;
    }
    return pkg === name && ver === version;
}

/** DSSEv1 PAE bytes: "DSSEv1 " + len(type) + " " + type + " " + len(body) + " " + body */
function dssePae(payloadType, payloadBytes) {
    const typeBytes = Buffer.from(String(payloadType), 'utf8');
    return Buffer.concat([
        Buffer.from(`DSSEv1 ${typeBytes.length} `, 'utf8'),
        typeBytes,
        Buffer.from(` ${payloadBytes.length} `, 'utf8'),
        payloadBytes,
    ]);
}

/** Verify one DSSE signature with the bundle certificate's public key. */
function verifyDsseSignature(publicKey, pae, signatureBytes) {
    const type = publicKey && publicKey.asymmetricKeyType;
    const tries = [];
    if (type === 'ed25519' || type === 'ed448') {
        tries.push([null, undefined]);
    } else if (type === 'ec') {
        const curve = String((publicKey.asymmetricKeyDetails && publicKey.asymmetricKeyDetails.namedCurve) || '');
        const hash = /384/.test(curve) ? 'sha384' : /521/.test(curve) ? 'sha512' : 'sha256';
        tries.push([hash, { dsaEncoding: 'der' }], [hash, { dsaEncoding: 'ieee-p1363' }]);
    } else {
        tries.push(['sha256', undefined]);
    }
    for (const [alg, opts] of tries) {
        try {
            if (crypto.verify(alg, pae, opts ? { key: publicKey, ...opts } : publicKey, signatureBytes)) return true;
        } catch (e) { /* try the next encoding */ }
    }
    return false;
}

// ---- pinned Fulcio trust root (known-gaps wave) ----
const DEPSTRUCT_TRUST_ROOT_ENV = 'VANT_DEPSTRUCT_TRUST_ROOT';
const DEPSTRUCT_TRUST_ROOT_PREVIOUS_ENV = 'VANT_DEPSTRUCT_TRUST_ROOT_PREVIOUS';
const DEPSTRUCT_REGISTRY_KEYS_ENV = 'VANT_DEPSTRUCT_REGISTRY_KEYS';
const DEPSTRUCT_TUF_ROOT_ENV = 'VANT_DEPSTRUCT_TUF_ROOT';
const DEPSTRUCT_TUF_ROOT_PREVIOUS_ENV = 'VANT_DEPSTRUCT_TUF_ROOT_PREVIOUS';
const DEPSTRUCT_TUF_TIMESTAMP_ENV = 'VANT_DEPSTRUCT_TUF_TIMESTAMP';
const DEPSTRUCT_TUF_SNAPSHOT_ENV = 'VANT_DEPSTRUCT_TUF_SNAPSHOT';
const DEPSTRUCT_TUF_TARGETS_ENV = 'VANT_DEPSTRUCT_TUF_TARGETS';
const DEPSTRUCT_TUF_STATE_ENV = 'VANT_DEPSTRUCT_TUF_STATE';
const DEPSTRUCT_TUF_MIRROR_ENV = 'VANT_DEPSTRUCT_TUF_MIRROR';
const DEPSTRUCT_TUF_MIRROR_TIMEOUT_MS_ENV = 'VANT_DEPSTRUCT_TUF_MIRROR_TIMEOUT_MS';
const DEPSTRUCT_TUF_CACHE_ENV = 'VANT_DEPSTRUCT_TUF_CACHE';
const DEPSTRUCT_TUF_TARGETS_DIR_ENV = 'VANT_DEPSTRUCT_TUF_TARGETS_DIR';
const DEPSTRUCT_PUBLISHER_IDENTITIES_ENV = 'VANT_DEPSTRUCT_PUBLISHER_IDENTITIES';
const TUF_MIRROR_DEFAULT_TIMEOUT_MS = 10000;
const TUF_MIRROR_MIN_TIMEOUT_MS = 100;
const TUF_MIRROR_MAX_TIMEOUT_MS = 60000;
const TUF_MIRROR_MAX_BYTES = 1024 * 1024;
const TUF_TARGETS_MAX_FILES = 64;
const TUF_TARGET_MAX_BYTES = 16 * 1024 * 1024;
const TUF_TARGETS_MAX_TOTAL_BYTES = 64 * 1024 * 1024;
const TUF_ROLES = ['root', 'timestamp', 'snapshot', 'targets'];
const TUF_STATE_SCHEMA = 'vant.depstruct.tuf-state/2';
const TUF_STATE_SCHEMA_V1 = 'vant.depstruct.tuf-state/1';
const TUF_ROOT_MAX_UPDATES = 32;
const TUF_DELEGATION_MAX_DEPTH = 8;
const TUF_DELEGATION_MAX_ROLES = 64;
const TUF_DELEGATION_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const TUF_SUCCINCT_PREFIX_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;
const TUF_CACHE_SCHEMA = 'vant.depstruct.tuf-http-cache/1';
const TUF_CACHE_MAX_ENTRIES = 256;
const TUF_CACHE_MAX_BYTES = 8 * 1024 * 1024;
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const TUF_ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

function _certFingerprint(cert) {
    return String(cert.fingerprint256 || '').replace(/:/g, '').toUpperCase();
}

function _certValidAt(cert, timeMs) {
    try {
        const from = cert.validFromDate instanceof Date ? cert.validFromDate.getTime() : NaN;
        const to = cert.validToDate instanceof Date ? cert.validToDate.getTime() : NaN;
        return Number.isFinite(from) && Number.isFinite(to) && timeMs >= from && timeMs <= to;
    } catch (e) {
        return false;
    }
}

/** Parse an optional trusted-root validFor {start, end} ISO window. */
function _parseValidFor(raw, label) {
    if (raw === undefined || raw === null) return null;
    if (!isPlainObject(raw) || typeof raw.start !== 'string' || typeof raw.end !== 'string') {
        throw new Error(`${label} validFor must be an object with start and end ISO timestamps`);
    }
    const fromMs = Date.parse(raw.start);
    const toMs = Date.parse(raw.end);
    if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) {
        throw new Error(`${label} validFor has an unparseable start or end timestamp`);
    }
    if (fromMs >= toMs) throw new Error(`${label} validFor start must be before end`);
    return { fromMs, toMs };
}

function _windowValidAt(window, timeMs) {
    if (!window) return true;
    return Number.isFinite(timeMs) && timeMs >= window.fromMs && timeMs <= window.toMs;
}

function _validKeyId(value) {
    if (typeof value !== 'string') return false;
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > 200) return false;
    for (let i = 0; i < trimmed.length; i++) {
        const c = trimmed.charCodeAt(i);
        if (c < 0x20 || c === 0x7f) return false;
    }
    return true;
}

function _parseRegistryPublicKey(raw, label) {
    if (typeof raw !== 'string' || !raw.trim()) {
        throw new Error(`${label} must be a PEM or base64 SPKI public key`);
    }
    let keyObject;
    try {
        if (raw.includes('-----BEGIN')) {
            keyObject = crypto.createPublicKey(raw);
        } else {
            const bytes = decodeBase64Strict(raw.trim());
            if (!bytes) throw new Error('not base64');
            keyObject = crypto.createPublicKey({ key: bytes, format: 'der', type: 'spki' });
        }
    } catch (e) {
        throw new Error(`${label} is not a parseable public key`);
    }
    const type = keyObject.asymmetricKeyType;
    const curve = String((keyObject.asymmetricKeyDetails && keyObject.asymmetricKeyDetails.namedCurve) || '');
    if (type !== 'ec' || !/p-256|prime256v1|secp256r1/i.test(curve)) {
        throw new Error(`${label} must be an ECDSA P-256 public key`);
    }
    return keyObject;
}

/** Parse a registry keyring object/array mapping keyid to a P-256 public key. */
function _parseRegistryKeyringValue(value, label) {
    if (value === undefined || value === null) return new Map();
    const entries = [];
    if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i++) {
            const entry = value[i];
            if (!isPlainObject(entry)) throw new Error(`${label}[${i}] must be an object with keyid and key`);
            const keyid = entry.keyid !== undefined ? entry.keyid : entry.keyId;
            if (!_validKeyId(keyid)) throw new Error(`${label}[${i}] has no valid keyid`);
            let raw = entry.key !== undefined ? entry.key : entry.pem;
            if (raw === undefined && entry.publicKey !== undefined) {
                raw = isPlainObject(entry.publicKey) ? entry.publicKey.rawBytes : entry.publicKey;
            }
            entries.push([keyid.trim(), raw, `${label}[${i}]`]);
        }
    } else if (isPlainObject(value)) {
        for (const keyid of Object.keys(value)) {
            if (!_validKeyId(keyid)) throw new Error(`${label} has an invalid keyid`);
            entries.push([keyid.trim(), value[keyid], `${label}[${JSON.stringify(keyid)}]`]);
        }
    } else {
        throw new Error(`${label} must be a JSON object or array mapping keyid to public key`);
    }
    if (!entries.length) throw new Error(`${label} is empty`);
    const out = new Map();
    for (const [keyid, raw, entryLabel] of entries) {
        if (out.has(keyid)) throw new Error(`${label} has duplicate keyid ${keyid}`);
        out.set(keyid, _parseRegistryPublicKey(raw, entryLabel));
    }
    return out;
}

/** Parse VANT_DEPSTRUCT_REGISTRY_KEYS: a JSON object or array of pinned keys. */
function parseRegistryKeyRing(raw, envName = DEPSTRUCT_REGISTRY_KEYS_ENV) {
    if (typeof raw !== 'string') throw new Error(`${envName} must be a JSON object mapping keyid to public key`);
    if (!raw.trim()) throw new Error(`${envName} is set but empty`);
    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch (e) {
        throw new Error(`${envName} is not valid JSON`);
    }
    return _parseRegistryKeyringValue(parsed, envName);
}

function _mergeRegistryKeys(primary, previous) {
    const out = new Map(primary || []);
    for (const [keyid, keyObject] of previous || []) {
        if (out.has(keyid)) {
            const a = out.get(keyid).export({ format: 'der', type: 'spki' }).toString('base64');
            const b = keyObject.export({ format: 'der', type: 'spki' }).toString('base64');
            if (a !== b) throw new Error(`registry keyid ${keyid} has conflicting public keys`);
            continue;
        }
        out.set(keyid, keyObject);
    }
    return out;
}

// ---- TUF metadata (known-gaps waves) ----
// Verifies pinned or mirror-rotated root metadata, local or remote
// timestamp/snapshot/targets metadata chained by version/hash/length,
// delegated targets roles (explicit and succinct hash bins), optional target
// artifact retrieval, optional conditional-request caching and a persisted
// version-floor state file across runs (including delegated roles). Publisher
// identity pinning is a separate certificate-SAN check in the bundle lane.

/** Deterministic sorted-key JSON bytes for the TUF `signed` object. */
function _canonicalJson(value) {
    if (value === null) return 'null';
    if (Array.isArray(value)) return '[' + value.map(_canonicalJson).join(',') + ']';
    if (typeof value === 'object') {
        const keys = Object.keys(value).sort();
        return '{' + keys.map((k) => JSON.stringify(k) + ':' + _canonicalJson(value[k])).join(',') + '}';
    }
    if (typeof value === 'string') return JSON.stringify(value);
    if (typeof value === 'number') {
        if (!Number.isFinite(value)) throw new Error('TUF root signed metadata has a non-finite number');
        return JSON.stringify(value);
    }
    if (typeof value === 'boolean') return value ? 'true' : 'false';
    throw new Error('TUF root signed metadata carries an unsupported value type');
}

function _parseTufPublicKey(entry, label) {
    if (!isPlainObject(entry)) throw new Error(`${label} must be an object`);
    if (entry.keytype !== 'ed25519') throw new Error(`${label}.keytype must be "ed25519"`);
    if (entry.scheme !== 'ed25519') throw new Error(`${label}.scheme must be "ed25519"`);
    if (!isPlainObject(entry.keyval) || typeof entry.keyval.public !== 'string' || !entry.keyval.public.trim()) {
        throw new Error(`${label}.keyval.public must be a non-empty Ed25519 public key`);
    }
    const raw = entry.keyval.public.trim();
    let keyObject;
    try {
        if (/^[0-9a-fA-F]{64}$/.test(raw)) {
            const bytes = Buffer.from(raw, 'hex');
            keyObject = crypto.createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, bytes]), format: 'der', type: 'spki' });
        } else if (raw.includes('-----BEGIN')) {
            keyObject = crypto.createPublicKey(raw);
        } else {
            const bytes = decodeBase64Strict(raw);
            if (!bytes) throw new Error('not hex, base64 or PEM');
            if (bytes.length === 32) {
                keyObject = crypto.createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, bytes]), format: 'der', type: 'spki' });
            } else {
                keyObject = crypto.createPublicKey({ key: bytes, format: 'der', type: 'spki' });
            }
        }
    } catch (e) {
        throw new Error(`${label}.keyval.public is not a parseable Ed25519 public key`);
    }
    if (keyObject.asymmetricKeyType !== 'ed25519') {
        throw new Error(`${label}.keyval.public must be an Ed25519 public key`);
    }
    return keyObject;
}

function _parseTufExpires(raw, label) {
    if (typeof raw !== 'string' || !TUF_ISO_RE.test(raw.trim())) {
        throw new Error(`${label} expires must be an ISO-8601 timestamp with timezone`);
    }
    const ms = Date.parse(raw.trim());
    if (!Number.isFinite(ms)) throw new Error(`${label} expires is not a parseable timestamp`);
    return ms;
}

/**
 * Parse and strictly validate a TUF root metadata object:
 *   { signed: { _type: 'root', version, expires, keys, roles: { root: { keyids, threshold } } },
 *     signatures: [{ keyid, sig }] }
 *
 * Ed25519 public keys accept a 64-character hex raw key (the TUF keyval
 * shape), a base64 raw 32-byte key or a PEM/SPKI public key. Malformed shapes
 * and keys throw (input fault, exit 2); signature threshold, expiry and
 * rollover verdicts live in verifyTufRoot (verification failures, exit 1).
 */
function parseTufRoot(obj, label = DEPSTRUCT_TUF_ROOT_ENV) {
    if (!isPlainObject(obj)) throw new Error(`${label} is not a JSON object`);
    const signed = obj.signed;
    if (!isPlainObject(signed)) throw new Error(`${label} has no signed object`);
    if (signed._type !== 'root') throw new Error(`${label} signed._type must be "root"`);
    if (!Number.isInteger(signed.version) || signed.version < 1) {
        throw new Error(`${label} signed.version must be a positive integer`);
    }
    const expires = signed.expires;
    const expiresMs = _parseTufExpires(expires, label);
    if (!isPlainObject(signed.keys) || !Object.keys(signed.keys).length) {
        throw new Error(`${label} signed.keys must be a non-empty object`);
    }
    const keys = new Map();
    for (const keyid of Object.keys(signed.keys)) {
        if (!_validKeyId(keyid) || keyid !== keyid.trim()) throw new Error(`${label} signed.keys has an invalid keyid`);
        if (keys.has(keyid)) throw new Error(`${label} signed.keys has duplicate keyid ${keyid}`);
        keys.set(keyid, _parseTufPublicKey(signed.keys[keyid], `${label} keys[${JSON.stringify(keyid)}]`));
    }
    if (!isPlainObject(signed.roles)) throw new Error(`${label} signed.roles must be an object`);
    const roles = {};
    for (const roleName of TUF_ROLES) {
        const parsedRole = _parseTufRole(signed, keys, roleName, label);
        if (!parsedRole) {
            if (roleName === 'root') throw new Error(`${label} signed.roles.root must be an object`);
            continue;
        }
        roles[roleName] = parsedRole;
    }
    const role = roles.root;
    const keyids = role.keyids;
    if (!Array.isArray(obj.signatures)) throw new Error(`${label} signatures must be an array`);
    const signatures = [];
    for (let i = 0; i < obj.signatures.length; i++) {
        const s = obj.signatures[i];
        if (!isPlainObject(s) || !_validKeyId(s.keyid) || s.keyid !== s.keyid.trim() || typeof s.sig !== 'string' || !s.sig.trim()) {
            throw new Error(`${label} signatures[${i}] must be { keyid, sig }`);
        }
        signatures.push({ keyid: s.keyid, sig: s.sig.trim() });
    }
    const canonicalBytes = Buffer.from(_canonicalJson(signed), 'utf8');
    return {
        version: signed.version,
        expires: expires.trim(),
        expiresMs,
        keys,
        keyids,
        threshold: role.threshold,
        roles,
        signatures,
        canonicalBytes,
        raw: obj,
    };
}

/** Parse one TUF role entry from a root's signed.roles (null when absent). */
function _parseTufRole(signed, keys, roleName, label) {
    if (!isPlainObject(signed.roles) || !Object.prototype.hasOwnProperty.call(signed.roles, roleName)) return null;
    const role = signed.roles[roleName];
    if (!isPlainObject(role)) throw new Error(`${label} signed.roles.${roleName} must be an object`);
    if (!Array.isArray(role.keyids) || !role.keyids.length) {
        throw new Error(`${label} signed.roles.${roleName}.keyids must be a non-empty array`);
    }
    if (!Number.isInteger(role.threshold) || role.threshold < 1) {
        throw new Error(`${label} signed.roles.${roleName}.threshold must be a positive integer`);
    }
    const keyids = [];
    const seenKeyids = new Set();
    for (const rawKid of role.keyids) {
        if (!_validKeyId(rawKid) || rawKid !== rawKid.trim()) throw new Error(`${label} signed.roles.${roleName}.keyids has an invalid keyid`);
        const kid = rawKid;
        if (seenKeyids.has(kid)) throw new Error(`${label} signed.roles.${roleName}.keyids has duplicate keyid ${kid}`);
        if (!keys.has(kid)) throw new Error(`${label} signed.roles.${roleName}.keyids names unknown keyid ${kid}`);
        seenKeyids.add(kid);
        keyids.push(kid);
    }
    if (role.threshold > keyids.length) {
        throw new Error(`${label} signed.roles.${roleName}.threshold ${role.threshold} exceeds its ${keyids.length} authorized keyid(s)`);
    }
    return { keyids, threshold: role.threshold };
}

/** Parse one meta entry from a TUF timestamp or snapshot metadata object. */
function _parseTufMetaEntry(entry, label) {
    if (!isPlainObject(entry)) throw new Error(`${label} must be an object`);
    if (!Number.isInteger(entry.version) || entry.version < 1) {
        throw new Error(`${label}.version must be a positive integer`);
    }
    if (!Number.isInteger(entry.length) || entry.length < 0) {
        throw new Error(`${label}.length must be a non-negative integer`);
    }
    if (!isPlainObject(entry.hashes) || typeof entry.hashes.sha256 !== 'string' || !/^[0-9a-fA-F]{64}$/.test(entry.hashes.sha256)) {
        throw new Error(`${label}.hashes.sha256 must be a 64-character hex sha256 digest`);
    }
    return { version: entry.version, length: entry.length, sha256: entry.hashes.sha256.toLowerCase() };
}

function _parseTufDelegationPath(raw, label) {
    if (typeof raw !== 'string' || !raw.trim() || raw.length > 256) {
        throw new Error(`${label} must be a non-empty path pattern up to 256 characters`);
    }
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f]/.test(raw)) throw new Error(`${label} contains control characters`);
    if (raw.startsWith('/') || raw.split('/').some((part) => part === '..')) {
        throw new Error(`${label} must be a relative target path pattern without .. segments`);
    }
    return raw;
}

/** Parse one TUF targets `signed.delegations` block; unknown features refuse. */
function _parseTufDelegations(signed, label, depth) {
    if (!isPlainObject(signed) || !Object.prototype.hasOwnProperty.call(signed, 'delegations')) return null;
    if (depth > TUF_DELEGATION_MAX_DEPTH) {
        throw new Error(`${label} delegated roles exceed the ${TUF_DELEGATION_MAX_DEPTH}-level depth limit`);
    }
    const delegations = signed.delegations;
    if (!isPlainObject(delegations)) throw new Error(`${label} signed.delegations must be an object`);
    for (const field of Object.keys(delegations)) {
        if (field !== 'keys' && field !== 'roles' && field !== 'succinct_roles') {
            throw new Error(`${label} signed.delegations.${field} is unsupported — delegated roles must use keys, roles and/or succinct_roles`);
        }
    }
    if (!isPlainObject(delegations.keys) || !Object.keys(delegations.keys).length) {
        throw new Error(`${label} signed.delegations.keys must be a non-empty object`);
    }
    const keys = new Map();
    for (const keyid of Object.keys(delegations.keys)) {
        if (!_validKeyId(keyid) || keyid !== keyid.trim()) {
            throw new Error(`${label} signed.delegations.keys has an invalid keyid`);
        }
        keys.set(keyid, _parseTufPublicKey(delegations.keys[keyid], `${label} delegations.keys[${JSON.stringify(keyid)}]`));
    }
    const hasRoles = Object.prototype.hasOwnProperty.call(delegations, 'roles');
    const hasSuccinct = Object.prototype.hasOwnProperty.call(delegations, 'succinct_roles');
    if (!hasRoles && !hasSuccinct) {
        throw new Error(`${label} signed.delegations must carry roles or succinct_roles`);
    }
    const roles = [];
    const seenNames = new Set();
    if (hasRoles) {
        if (!Array.isArray(delegations.roles) || !delegations.roles.length) {
            throw new Error(`${label} signed.delegations.roles must be a non-empty array`);
        }
        if (delegations.roles.length > TUF_DELEGATION_MAX_ROLES) {
            throw new Error(`${label} signed.delegations.roles exceeds the ${TUF_DELEGATION_MAX_ROLES}-role limit`);
        }
        for (let i = 0; i < delegations.roles.length; i++) {
            const role = delegations.roles[i];
            const roleLabel = `${label} delegations.roles[${i}]`;
            if (!isPlainObject(role)) throw new Error(`${roleLabel} must be an object`);
            const allowed = new Set(['name', 'keyids', 'threshold', 'paths', 'path_hash_prefixes', 'terminating']);
            for (const field of Object.keys(role)) {
                if (!allowed.has(field)) throw new Error(`${roleLabel}.${field} is not a supported delegation field`);
            }
            if (typeof role.name !== 'string' || !TUF_DELEGATION_NAME_RE.test(role.name)
                || TUF_ROLES.includes(role.name) || role.name.includes('..') || seenNames.has(role.name)) {
                throw new Error(`${roleLabel}.name must be a unique safe role name that is not a top-level TUF role`);
            }
            seenNames.add(role.name);
            if (!Array.isArray(role.keyids) || !role.keyids.length) {
                throw new Error(`${roleLabel}.keyids must be a non-empty array`);
            }
            if (!Number.isInteger(role.threshold) || role.threshold < 1) {
                throw new Error(`${roleLabel}.threshold must be a positive integer`);
            }
            const keyids = [];
            const seenKeyids = new Set();
            for (const rawKid of role.keyids) {
                if (!_validKeyId(rawKid) || rawKid !== rawKid.trim() || seenKeyids.has(rawKid) || !keys.has(rawKid)) {
                    throw new Error(`${roleLabel}.keyids must name distinct authorized delegation keyids`);
                }
                seenKeyids.add(rawKid);
                keyids.push(rawKid);
            }
            if (role.threshold > keyids.length) {
                throw new Error(`${roleLabel}.threshold ${role.threshold} exceeds its ${keyids.length} authorized keyid(s)`);
            }
            if (role.terminating !== undefined && typeof role.terminating !== 'boolean') {
                throw new Error(`${roleLabel}.terminating must be a boolean`);
            }
            const hasPaths = Object.prototype.hasOwnProperty.call(role, 'paths');
            const hasPrefixes = Object.prototype.hasOwnProperty.call(role, 'path_hash_prefixes');
            if (hasPaths && hasPrefixes) {
                throw new Error(`${roleLabel} cannot carry both paths and path_hash_prefixes`);
            }
            if (!hasPaths && !hasPrefixes) {
                throw new Error(`${roleLabel} must carry paths or path_hash_prefixes`);
            }
            let paths = null;
            let pathHashPrefixes = null;
            if (hasPaths) {
                if (!Array.isArray(role.paths) || !role.paths.length) throw new Error(`${roleLabel}.paths must be a non-empty array`);
                if (role.paths.length > TUF_DELEGATION_MAX_ROLES) throw new Error(`${roleLabel}.paths exceeds the ${TUF_DELEGATION_MAX_ROLES}-entry limit`);
                paths = role.paths.map((p, idx) => _parseTufDelegationPath(p, `${roleLabel}.paths[${idx}]`));
            } else {
                if (!Array.isArray(role.path_hash_prefixes) || !role.path_hash_prefixes.length) {
                    throw new Error(`${roleLabel}.path_hash_prefixes must be a non-empty array`);
                }
                if (role.path_hash_prefixes.length > TUF_DELEGATION_MAX_ROLES) {
                    throw new Error(`${roleLabel}.path_hash_prefixes exceeds the ${TUF_DELEGATION_MAX_ROLES}-entry limit`);
                }
                for (let j = 0; j < role.path_hash_prefixes.length; j++) {
                    const prefix = role.path_hash_prefixes[j];
                    if (typeof prefix !== 'string' || !/^[0-9a-fA-F]{64}$/.test(prefix)) {
                        throw new Error(`${roleLabel}.path_hash_prefixes[${j}] must be a 64-character hex sha256 prefix`);
                    }
                }
                pathHashPrefixes = role.path_hash_prefixes.map((p) => p.toLowerCase());
            }
            roles.push({ name: role.name, keyids, threshold: role.threshold, paths, pathHashPrefixes, terminating: role.terminating === true });
        }
    }
    let succinctRoles = null;
    if (hasSuccinct) {
        const sr = delegations.succinct_roles;
        const srLabel = `${label} delegations.succinct_roles`;
        if (!isPlainObject(sr)) throw new Error(`${srLabel} must be an object`);
        const allowed = new Set(['keyids', 'threshold', 'bit_length', 'name_prefix']);
        for (const field of Object.keys(sr)) {
            if (!allowed.has(field)) throw new Error(`${srLabel}.${field} is not a supported succinct delegation field`);
        }
        if (!Array.isArray(sr.keyids) || !sr.keyids.length) {
            throw new Error(`${srLabel}.keyids must be a non-empty array`);
        }
        if (!Number.isInteger(sr.threshold) || sr.threshold < 1) {
            throw new Error(`${srLabel}.threshold must be a positive integer`);
        }
        const keyids = [];
        const seenKeyids = new Set();
        for (const rawKid of sr.keyids) {
            if (!_validKeyId(rawKid) || rawKid !== rawKid.trim() || seenKeyids.has(rawKid) || !keys.has(rawKid)) {
                throw new Error(`${srLabel}.keyids must name distinct authorized delegation keyids`);
            }
            seenKeyids.add(rawKid);
            keyids.push(rawKid);
        }
        if (sr.threshold > keyids.length) {
            throw new Error(`${srLabel}.threshold ${sr.threshold} exceeds its ${keyids.length} authorized keyid(s)`);
        }
        if (!Number.isInteger(sr.bit_length) || sr.bit_length < 1 || sr.bit_length > 32) {
            throw new Error(`${srLabel}.bit_length must be an integer between 1 and 32`);
        }
        if (typeof sr.name_prefix !== 'string' || !TUF_SUCCINCT_PREFIX_RE.test(sr.name_prefix)
            || sr.name_prefix.includes('..')) {
            throw new Error(`${srLabel}.name_prefix must be a safe non-empty prefix`);
        }
        const suffixLength = Math.ceil(sr.bit_length / 4);
        const maxBin = (2 ** sr.bit_length - 1).toString(16).padStart(suffixLength, '0');
        const sampleBin = `${sr.name_prefix}-${maxBin}`;
        if (!TUF_DELEGATION_NAME_RE.test(sampleBin) || TUF_ROLES.includes(sampleBin)) {
            throw new Error(`${srLabel}.name_prefix produces an unsafe delegated role name`);
        }
        succinctRoles = {
            keyids,
            threshold: sr.threshold,
            bitLength: sr.bit_length,
            namePrefix: sr.name_prefix,
            suffixLength,
        };
    }
    return { keys, roles, succinctRoles, depth };
}

/** Compute the TAP 15 succinct hash-bin role name for one target path. */
function tufSuccinctRoleName(succinct, targetName) {
    if (!succinct || typeof targetName !== 'string') return null;
    const digest = crypto.createHash('sha256').update(targetName, 'utf8').digest('hex');
    const width = Math.ceil(succinct.bitLength / 4);
    const top = parseInt(digest.slice(0, width), 16) >> (width * 4 - succinct.bitLength);
    return `${succinct.namePrefix}-${top.toString(16).padStart(width, '0')}`;
}

/** True when a role name is one valid succinct hash-bin role for this delegation. */
function _isTufSuccinctBinRoleName(succinct, roleName) {
    if (!succinct || typeof roleName !== 'string') return false;
    const prefix = `${succinct.namePrefix}-`;
    if (!roleName.startsWith(prefix)) return false;
    const suffix = roleName.slice(prefix.length);
    if (!new RegExp('^[0-9a-f]' + '{' + succinct.suffixLength + '}$').test(suffix)) return false;
    const bin = parseInt(suffix, 16);
    return Number.isInteger(bin) && bin >= 0 && bin < (2 ** succinct.bitLength);
}

/** Find snapshot-listed succinct bin role names for one delegation block. */
function _tufSuccinctBinNamesInSnapshot(succinct, snapshotMetadata) {
    const meta = snapshotMetadata && isPlainObject(snapshotMetadata.meta) ? snapshotMetadata.meta : {};
    const prefix = `${succinct.namePrefix}-`;
    const suffixLength = succinct.suffixLength;
    const maxBin = (2 ** succinct.bitLength - 1);
    const out = [];
    for (const fileName of Object.keys(meta)) {
        if (!fileName.endsWith('.json')) continue;
        const roleName = fileName.slice(0, -5);
        if (!_isTufSuccinctBinRoleName(succinct, roleName)) continue;
        const suffix = roleName.slice(prefix.length);
        if (suffix.length !== suffixLength) continue;
        if (!Number.isInteger(parseInt(suffix, 16)) || parseInt(suffix, 16) > maxBin) continue;
        out.push(roleName);
    }
    out.sort();
    return out;
}

/** True when a target name matches one TUF delegation path pattern or hash prefix. */
function tufDelegationAllowsTarget(role, targetName) {
    if (!role || typeof targetName !== 'string') return false;
    if (Array.isArray(role.paths)) {
        const special = new Set('.*+?^${}()|[]\\');
        return role.paths.some((pattern) => {
            let expr = '^';
            for (const ch of pattern) {
                if (ch === '*') expr += '.*';
                else if (ch === '?') expr += '.';
                else expr += special.has(ch) ? '\\' + ch : ch;
            }
            expr += '$';
            try {
                return new RegExp(expr).test(targetName);
            } catch (e) {
                return false;
            }
        });
    }
    if (Array.isArray(role.pathHashPrefixes)) {
        const digest = crypto.createHash('sha256').update(targetName, 'utf8').digest('hex');
        return role.pathHashPrefixes.some((prefix) => digest.startsWith(prefix));
    }
    return false;
}

/**
 * Parse and strictly validate a pinned TUF timestamp, snapshot or targets
 * metadata object. Shapes and field types throw (input fault, exit 2);
 * signature, expiry, chain and version verdicts live in verifyTufPins.
 */
function parseTufMetadata(obj, expectedType, label, opts = {}) {
    if (expectedType !== 'timestamp' && expectedType !== 'snapshot' && expectedType !== 'targets') {
        throw new Error(`${label} expected TUF metadata type must be timestamp, snapshot or targets`);
    }
    if (!isPlainObject(obj)) throw new Error(`${label} is not a JSON object`);
    const signed = obj.signed;
    if (!isPlainObject(signed)) throw new Error(`${label} has no signed object`);
    if (signed._type !== expectedType) throw new Error(`${label} signed._type must be "${expectedType}"`);
    if (!Number.isInteger(signed.version) || signed.version < 1) {
        throw new Error(`${label} signed.version must be a positive integer`);
    }
    const expires = signed.expires;
    const expiresMs = _parseTufExpires(expires, label);
    let meta = null;
    let targets = null;
    let delegations = null;
    if (expectedType === 'timestamp' || expectedType === 'snapshot') {
        const childName = expectedType === 'timestamp' ? 'snapshot.json' : 'targets.json';
        if (!isPlainObject(signed.meta)) throw new Error(`${label} signed.meta must be an object`);
        if (!isPlainObject(signed.meta[childName])) throw new Error(`${label} signed.meta must carry ${childName}`);
        meta = {};
        for (const name of Object.keys(signed.meta)) {
            meta[name] = _parseTufMetaEntry(signed.meta[name], `${label} signed.meta[${JSON.stringify(name)}]`);
        }
    } else {
        if (!isPlainObject(signed.targets)) throw new Error(`${label} signed.targets must be an object`);
        targets = {};
        for (const [name, desc] of Object.entries(signed.targets)) {
            if (!isPlainObject(desc)) throw new Error(`${label} signed.targets[${JSON.stringify(name)}] must be an object`);
            if (desc.length !== undefined && (!Number.isInteger(desc.length) || desc.length < 0)) {
                throw new Error(`${label} signed.targets[${JSON.stringify(name)}].length must be a non-negative integer`);
            }
            if (desc.hashes !== undefined) {
                if (!isPlainObject(desc.hashes)) throw new Error(`${label} signed.targets[${JSON.stringify(name)}].hashes must be an object`);
                for (const [alg, digest] of Object.entries(desc.hashes)) {
                    if (typeof digest !== 'string' || !/^[0-9a-fA-F]{32,128}$/.test(digest)) {
                        throw new Error(`${label} signed.targets[${JSON.stringify(name)}].hashes.${alg} must be a hex digest`);
                    }
                }
            }
            targets[name] = { length: desc.length, hashes: desc.hashes || null };
        }
        delegations = _parseTufDelegations(signed, label, Number.isInteger(opts.delegationDepth) ? opts.delegationDepth : 0);
    }
    if (!Array.isArray(obj.signatures)) throw new Error(`${label} signatures must be an array`);
    const signatures = [];
    for (let i = 0; i < obj.signatures.length; i++) {
        const s = obj.signatures[i];
        if (!isPlainObject(s) || !_validKeyId(s.keyid) || s.keyid !== s.keyid.trim() || typeof s.sig !== 'string' || !s.sig.trim()) {
            throw new Error(`${label} signatures[${i}] must be { keyid, sig }`);
        }
        signatures.push({ keyid: s.keyid, sig: s.sig.trim() });
    }
    const canonicalBytes = Buffer.from(_canonicalJson(signed), 'utf8');
    return {
        type: expectedType,
        version: signed.version,
        expires: expires.trim(),
        expiresMs,
        meta,
        targets,
        delegations,
        signatures,
        canonicalBytes,
        raw: obj,
    };
}

/** Parse the persisted TUF conditional-request cache file. */
function parseTufCache(obj, label = DEPSTRUCT_TUF_CACHE_ENV) {
    if (!isPlainObject(obj)) throw new Error(`${label} is not a JSON object`);
    if (obj.schema !== TUF_CACHE_SCHEMA) throw new Error(`${label} schema must be "${TUF_CACHE_SCHEMA}"`);
    if (!isPlainObject(obj.entries)) throw new Error(`${label} entries must be an object`);
    const keys = Object.keys(obj.entries);
    if (keys.length > TUF_CACHE_MAX_ENTRIES) throw new Error(`${label} entries exceed the ${TUF_CACHE_MAX_ENTRIES}-entry limit`);
    if (obj.updatedAt !== undefined && (typeof obj.updatedAt !== 'string' || !TUF_ISO_RE.test(obj.updatedAt))) {
        throw new Error(`${label} updatedAt must be an ISO-8601 timestamp with timezone`);
    }
    const entries = new Map();
    for (const key of keys) {
        // eslint-disable-next-line no-control-regex
        if (typeof key !== 'string' || !key || key.length > 2048 || /[\u0000-\u001f\u007f]/.test(key)) {
            throw new Error(`${label} has an invalid entry URL`);
        }
        let parsedUrl;
        try {
            parsedUrl = new URL(key);
        } catch (e) {
            throw new Error(`${label} has an invalid entry URL`);
        }
        if ((parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') || parsedUrl.username || parsedUrl.password
            || parsedUrl.search || parsedUrl.hash) {
            throw new Error(`${label} entry URL must be a plain http(s) URL without credentials, query or fragment`);
        }
        const entry = obj.entries[key];
        if (!isPlainObject(entry)) throw new Error(`${label} entry ${JSON.stringify(key)} must be an object`);
        for (const field of Object.keys(entry)) {
            if (field !== 'etag' && field !== 'lastModified' && field !== 'body') {
                throw new Error(`${label} entry ${JSON.stringify(key)} has unknown field ${field}`);
            }
        }
        const etag = entry.etag === undefined || entry.etag === null ? null : entry.etag;
        const lastModified = entry.lastModified === undefined || entry.lastModified === null ? null : entry.lastModified;
        // eslint-disable-next-line no-control-regex
        if (etag !== null && (typeof etag !== 'string' || !etag || etag.length > 512 || /[\u0000-\u001f\u007f]/.test(etag))) {
            throw new Error(`${label} entry ${JSON.stringify(key)} has an invalid etag`);
        }
        // eslint-disable-next-line no-control-regex
        if (lastModified !== null && (typeof lastModified !== 'string' || !lastModified || lastModified.length > 512 || /[\u0000-\u001f\u007f]/.test(lastModified))) {
            throw new Error(`${label} entry ${JSON.stringify(key)} has an invalid lastModified`);
        }
        if (!etag && !lastModified) throw new Error(`${label} entry ${JSON.stringify(key)} needs etag or lastModified`);
        const body = decodeBase64Strict(entry.body);
        if (!body) throw new Error(`${label} entry ${JSON.stringify(key)} body must be non-empty base64`);
        if (body.length > TUF_MIRROR_MAX_BYTES) {
            throw new Error(`${label} entry ${JSON.stringify(key)} body exceeds the ${TUF_MIRROR_MAX_BYTES}-byte limit`);
        }
        entries.set(key, { etag, lastModified, body });
    }
    return { schema: TUF_CACHE_SCHEMA, entries, updatedAt: obj.updatedAt || null };
}

/** Parse the persisted TUF version-floor state file (v2; v1 accepted). */
function parseTufState(obj, label = DEPSTRUCT_TUF_STATE_ENV) {
    if (!isPlainObject(obj)) throw new Error(`${label} is not a JSON object`);
    if (obj.schema !== TUF_STATE_SCHEMA && obj.schema !== TUF_STATE_SCHEMA_V1) {
        throw new Error(`${label} schema must be "${TUF_STATE_SCHEMA}" or legacy "${TUF_STATE_SCHEMA_V1}"`);
    }
    if (!isPlainObject(obj.versions)) throw new Error(`${label} versions must be an object`);
    const versions = {};
    for (const [role, version] of Object.entries(obj.versions)) {
        if (!TUF_ROLES.includes(role)) throw new Error(`${label} versions has unknown role ${role}`);
        if (!Number.isInteger(version) || version < 1) throw new Error(`${label} versions.${role} must be a positive integer`);
        versions[role] = version;
    }
    const delegated = {};
    if (obj.schema === TUF_STATE_SCHEMA) {
        if (obj.delegated !== undefined) {
            if (!isPlainObject(obj.delegated)) throw new Error(`${label} delegated must be an object`);
            const names = Object.keys(obj.delegated);
            if (names.length > TUF_DELEGATION_MAX_ROLES) {
                throw new Error(`${label} delegated exceeds the ${TUF_DELEGATION_MAX_ROLES}-role limit`);
            }
            for (const role of names) {
                if (typeof role !== 'string' || !TUF_DELEGATION_NAME_RE.test(role) || role.includes('..') || TUF_ROLES.includes(role)) {
                    throw new Error(`${label} delegated has invalid role ${role}`);
                }
                const version = obj.delegated[role];
                if (!Number.isInteger(version) || version < 1) {
                    throw new Error(`${label} delegated.${role} must be a positive integer`);
                }
                delegated[role] = version;
            }
        }
    } else if (obj.delegated !== undefined) {
        throw new Error(`${label} legacy schema does not support delegated version floors`);
    }
    if (obj.updatedAt !== undefined && (typeof obj.updatedAt !== 'string' || !TUF_ISO_RE.test(obj.updatedAt))) {
        throw new Error(`${label} updatedAt must be an ISO-8601 timestamp with timezone`);
    }
    return {
        schema: TUF_STATE_SCHEMA,
        versions,
        delegated,
        updatedAt: obj.updatedAt || null,
        legacySchema: obj.schema === TUF_STATE_SCHEMA_V1,
    };
}

function _decodeTufSignature(value) {
    if (typeof value !== 'string') return null;
    const s = value.trim();
    if (/^[0-9a-fA-F]{128}$/.test(s)) return Buffer.from(s, 'hex');
    const bytes = decodeBase64Strict(s);
    if (bytes && bytes.length === 64) return bytes;
    return null;
}

function _verifyTufThreshold(root, keys = root.keys, keyids = root.keyids, threshold = root.threshold) {
    const authorized = new Set(keyids);
    const valid = new Set();
    let unknown = 0;
    let malformed = 0;
    let bad = 0;
    for (const entry of root.signatures) {
        if (!authorized.has(entry.keyid) || !keys.has(entry.keyid)) {
            unknown += 1;
            continue;
        }
        if (valid.has(entry.keyid)) continue;
        const bytes = _decodeTufSignature(entry.sig);
        if (!bytes) {
            malformed += 1;
            continue;
        }
        let ok = false;
        try {
            ok = crypto.verify(null, root.canonicalBytes, keys.get(entry.keyid), bytes) === true;
        } catch (e) {
            ok = false;
        }
        if (ok) valid.add(entry.keyid);
        else bad += 1;
    }
    return { ok: valid.size >= threshold, valid: [...valid], threshold, authorized: keyids.length, unknown, malformed, bad };
}

/**
 * Verify a parsed TUF root's self threshold and expiry, and when `previous` is
 * given also the staged rollover: previous root self threshold + expiry,
 * current version strictly greater than previous (rollback refused), current
 * signatures satisfying the previous root's threshold, and no conflicting
 * public key under a shared keyid.
 * Returns { ok, findings: [{ id, message }] }.
 */
function verifyTufRoot(root, opts = {}) {
    const findings = [];
    const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
    const label = opts.label || 'TUF root';
    const previous = opts.previous || null;
    const push = (message) => findings.push({ id: 'provenance:tuf-root', message });
    if (nowMs >= root.expiresMs) {
        push(`${label} v${root.version} expired at ${root.expires} (checked ${new Date(nowMs).toISOString()})`);
    }
    const self = _verifyTufThreshold(root);
    if (!self.ok) {
        push(`${label} v${root.version} signature threshold not met: ${self.valid.length} valid distinct signature(s) for threshold ${self.threshold} (authorized ${self.authorized}, bad ${self.bad}, unknown ${self.unknown}, malformed ${self.malformed})`);
    }
    if (previous) {
        if (nowMs >= previous.expiresMs) {
            push(`previous TUF root v${previous.version} expired at ${previous.expires} (checked ${new Date(nowMs).toISOString()})`);
        }
        const prevSelf = _verifyTufThreshold(previous);
        if (!prevSelf.ok) {
            push(`previous TUF root v${previous.version} signature threshold not met: ${prevSelf.valid.length} valid distinct signature(s) for threshold ${prevSelf.threshold}`);
        }
        if (!(root.version > previous.version)) {
            push(`${label} v${root.version} is not greater than previous v${previous.version} — rollback refused`);
        }
        const oldOverCurrent = _verifyTufThreshold(root, previous.keys, previous.keyids, previous.threshold);
        if (!oldOverCurrent.ok) {
            push(`${label} v${root.version} is not signed by the previous root threshold: ${oldOverCurrent.valid.length} valid distinct signature(s) for previous threshold ${previous.threshold}`);
        }
        for (const [keyid, keyObject] of root.keys) {
            if (!previous.keys.has(keyid)) continue;
            const a = keyObject.export({ format: 'der', type: 'spki' }).toString('base64');
            const b = previous.keys.get(keyid).export({ format: 'der', type: 'spki' }).toString('base64');
            if (a !== b) push(`${label} v${root.version} and previous v${previous.version} have conflicting public keys for keyid ${keyid}`);
        }
    }
    return { ok: findings.length === 0, findings };
}

function loadTufRoot(filePath, envName = DEPSTRUCT_TUF_ROOT_ENV) {
    if (typeof filePath !== 'string' || !filePath.trim()) {
        throw new Error(`${envName} is set but empty`);
    }
    let text;
    try {
        text = fs.readFileSync(path.resolve(filePath), 'utf8');
    } catch (e) {
        throw new Error(`${envName} ${filePath} is not readable (${e.code || e.message})`);
    }
    let parsed;
    try {
        parsed = JSON.parse(text);
    } catch (e) {
        throw new Error(`${envName} ${filePath} is not readable JSON`);
    }
    return parseTufRoot(parsed, envName);
}

/** Load a pinned TUF root and optional previous root for staged rollover. */
function loadTufRoots(env = process.env) {
    const has = (key) => Object.prototype.hasOwnProperty.call(env, key);
    if (!has(DEPSTRUCT_TUF_ROOT_ENV)) {
        if (has(DEPSTRUCT_TUF_ROOT_PREVIOUS_ENV)) {
            throw new Error(`${DEPSTRUCT_TUF_ROOT_PREVIOUS_ENV} is set but ${DEPSTRUCT_TUF_ROOT_ENV} is not — a previous TUF root alone is not a valid pin`);
        }
        return null;
    }
    const current = loadTufRoot(env[DEPSTRUCT_TUF_ROOT_ENV], DEPSTRUCT_TUF_ROOT_ENV);
    if (!has(DEPSTRUCT_TUF_ROOT_PREVIOUS_ENV)) return { current, previous: null, rollover: false };
    const previous = loadTufRoot(env[DEPSTRUCT_TUF_ROOT_PREVIOUS_ENV], DEPSTRUCT_TUF_ROOT_PREVIOUS_ENV);
    for (const [keyid, keyObject] of current.keys) {
        if (!previous.keys.has(keyid)) continue;
        const a = keyObject.export({ format: 'der', type: 'spki' }).toString('base64');
        const b = previous.keys.get(keyid).export({ format: 'der', type: 'spki' }).toString('base64');
        if (a !== b) {
            throw new Error(`${DEPSTRUCT_TUF_ROOT_ENV} and ${DEPSTRUCT_TUF_ROOT_PREVIOUS_ENV} have conflicting public keys for keyid ${keyid}`);
        }
    }
    return { current, previous, rollover: true };
}

/** Verify loaded TUF roots; null returns an empty pass (nothing pinned). */
function verifyTufRoots(loaded, opts = {}) {
    if (!loaded) return { ok: true, findings: [] };
    return verifyTufRoot(loaded.current, {
        ...opts,
        previous: loaded.previous || null,
        label: loaded.rollover ? 'current TUF root' : 'TUF root',
    });
}

/** Load one pinned TUF update metadata file, keeping its raw bytes for chain binding. */
function loadTufMetadata(filePath, envName, expectedType) {
    if (typeof filePath !== 'string' || !filePath.trim()) {
        throw new Error(`${envName} is set but empty`);
    }
    let bytes;
    try {
        bytes = fs.readFileSync(path.resolve(filePath));
    } catch (e) {
        throw new Error(`${envName} ${filePath} is not readable (${e.code || e.message})`);
    }
    let parsed;
    try {
        parsed = JSON.parse(bytes.toString('utf8'));
    } catch (e) {
        throw new Error(`${envName} ${filePath} is not readable JSON`);
    }
    return { metadata: parseTufMetadata(parsed, expectedType, envName), bytes, path: path.resolve(filePath) };
}

/** Load the optional persisted TUF version-floor state file. */
function _loadTufStatePins(env) {
    const has = (key) => Object.prototype.hasOwnProperty.call(env, key);
    if (!has(DEPSTRUCT_TUF_STATE_ENV)) return { statePath: null, state: null };
    const rawPath = env[DEPSTRUCT_TUF_STATE_ENV];
    if (typeof rawPath !== 'string' || !rawPath.trim()) throw new Error(`${DEPSTRUCT_TUF_STATE_ENV} is set but empty`);
    const statePath = path.resolve(rawPath);
    let text = null;
    try {
        text = fs.readFileSync(statePath, 'utf8');
    } catch (e) {
        if (!e || e.code !== 'ENOENT') {
            throw new Error(`${DEPSTRUCT_TUF_STATE_ENV} ${rawPath} is not readable (${(e && (e.code || e.message)) || 'error'})`);
        }
    }
    if (text === null) return { statePath, state: null };
    let parsed;
    try {
        parsed = JSON.parse(text);
    } catch (e) {
        throw new Error(`${DEPSTRUCT_TUF_STATE_ENV} ${rawPath} is not readable JSON`);
    }
    return { statePath, state: parseTufState(parsed, DEPSTRUCT_TUF_STATE_ENV) };
}

/** Load the optional conditional-request cache file for the mirror lane. */
function _loadTufCache(env) {
    const has = (key) => Object.prototype.hasOwnProperty.call(env, key);
    if (!has(DEPSTRUCT_TUF_CACHE_ENV)) return { cachePath: null, cache: null };
    const rawPath = env[DEPSTRUCT_TUF_CACHE_ENV];
    if (typeof rawPath !== 'string' || !rawPath.trim()) throw new Error(`${DEPSTRUCT_TUF_CACHE_ENV} is set but empty`);
    const cachePath = path.resolve(rawPath);
    let bytes;
    try {
        bytes = fs.readFileSync(cachePath);
    } catch (e) {
        if (e && e.code === 'ENOENT') {
            return { cachePath, cache: { schema: TUF_CACHE_SCHEMA, entries: new Map(), updatedAt: null } };
        }
        throw new Error(`${DEPSTRUCT_TUF_CACHE_ENV} ${rawPath} is not readable (${(e && (e.code || e.message)) || 'error'})`);
    }
    if (bytes.length > TUF_CACHE_MAX_BYTES) {
        throw new Error(`${DEPSTRUCT_TUF_CACHE_ENV} ${rawPath} is ${bytes.length} bytes — exceeds the ${TUF_CACHE_MAX_BYTES}-byte limit`);
    }
    let parsed;
    try {
        parsed = JSON.parse(bytes.toString('utf8'));
    } catch (e) {
        throw new Error(`${DEPSTRUCT_TUF_CACHE_ENV} ${rawPath} is not readable JSON`);
    }
    return { cachePath, cache: parseTufCache(parsed, DEPSTRUCT_TUF_CACHE_ENV) };
}

/**
 * Load all local TUF pins from env: root (+ optional previous root), optional
 * local timestamp/snapshot/targets metadata, and optional persisted state path.
 * Any malformed, missing or partial pin input throws (tool fault, exit 2).
 * Returns null when no TUF pin is configured. Remote mirror pins use
 * loadTufPinsAsync/fetchTufRemote instead.
 */
function loadTufPins(env = process.env) {
    const has = (key) => Object.prototype.hasOwnProperty.call(env, key);
    if (has(DEPSTRUCT_TUF_MIRROR_ENV)) {
        throw new Error(`${DEPSTRUCT_TUF_MIRROR_ENV} requires the async TUF mirror loader (loadTufPinsAsync)`);
    }
    if (has(DEPSTRUCT_TUF_CACHE_ENV)) {
        throw new Error(`${DEPSTRUCT_TUF_CACHE_ENV} requires ${DEPSTRUCT_TUF_MIRROR_ENV} — the conditional cache applies only to the mirror lane`);
    }
    if (has(DEPSTRUCT_TUF_TARGETS_DIR_ENV)) {
        throw new Error(`${DEPSTRUCT_TUF_TARGETS_DIR_ENV} requires ${DEPSTRUCT_TUF_MIRROR_ENV} — target artifacts are fetched only from the mirror lane`);
    }
    const updateEnvs = [DEPSTRUCT_TUF_TIMESTAMP_ENV, DEPSTRUCT_TUF_SNAPSHOT_ENV, DEPSTRUCT_TUF_TARGETS_ENV];
    const anyUpdate = updateEnvs.some((name) => has(name));
    const roots = loadTufRoots(env);
    if (!roots) {
        const stray = [...updateEnvs, DEPSTRUCT_TUF_STATE_ENV].find((name) => has(name));
        if (stray) {
            throw new Error(`${stray} is set but ${DEPSTRUCT_TUF_ROOT_ENV} is not — TUF update metadata and persisted state need a pinned root`);
        }
        return null;
    }
    const { statePath, state } = _loadTufStatePins(env);
    let updates = null;
    if (anyUpdate) {
        for (const name of updateEnvs) {
            if (!has(name)) {
                throw new Error(`${name} is required when TUF update metadata is pinned (set timestamp, snapshot and targets together)`);
            }
            if (typeof env[name] !== 'string' || !env[name].trim()) throw new Error(`${name} is set but empty`);
        }
        const timestamp = loadTufMetadata(env[DEPSTRUCT_TUF_TIMESTAMP_ENV], DEPSTRUCT_TUF_TIMESTAMP_ENV, 'timestamp');
        const snapshot = loadTufMetadata(env[DEPSTRUCT_TUF_SNAPSHOT_ENV], DEPSTRUCT_TUF_SNAPSHOT_ENV, 'snapshot');
        const targets = loadTufMetadata(env[DEPSTRUCT_TUF_TARGETS_ENV], DEPSTRUCT_TUF_TARGETS_ENV, 'targets');
        for (const type of ['timestamp', 'snapshot', 'targets']) {
            if (!roots.current.roles || !roots.current.roles[type]) {
                throw new Error(`${DEPSTRUCT_TUF_ROOT_ENV} has no signed.roles.${type} role — TUF ${type} metadata cannot be verified`);
            }
        }
        updates = { timestamp, snapshot, targets, delegated: _collectTufDelegatedLocal(targets, snapshot) };
    }
    return { roots, updates, state, statePath };
}

/** Parse an IPv4 literal into four octets, or null when it is not one. */
function _parseIpv4Literal(host) {
    const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
    if (!match) return null;
    const parts = match.slice(1).map(Number);
    if (parts.some((n) => n > 255)) return null;
    return parts;
}

function _ipv4Scope(parts) {
    const [a, b, c] = parts;
    if (a === 127) return 'loopback';
    if (a === 0 || a === 10 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
        || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)
        || (a === 198 && (b === 18 || b === 19)) || (a === 192 && b === 0 && c === 0)
        || (a === 192 && b === 0 && c === 2) || (a === 198 && b === 51 && c === 100)
        || (a === 203 && b === 0 && c === 113) || a >= 224 || a === 255) return 'private';
    return 'public';
}

/** Classify an IP literal as loopback, private/non-routable or public; null for hostnames. */
function _ipLiteralScope(hostname) {
    const host = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
    const kind = net.isIP(host);
    if (kind === 4) {
        const parts = _parseIpv4Literal(host);
        return parts ? _ipv4Scope(parts) : 'private';
    }
    if (kind === 6) {
        const lower = host.toLowerCase();
        if (lower.includes('%')) return 'private';
        if (lower === '::1' || lower === '0:0:0:0:0:0:0:1') return 'loopback';
        if (lower === '::' || lower === '0:0:0:0:0:0:0:0') return 'private';
        if (lower.startsWith('::ffff:')) {
            const tail = lower.slice(7);
            const mapped = _parseIpv4Literal(tail);
            if (mapped) return _ipv4Scope(mapped);
            return 'private';
        }
        const first = lower.split(':')[0];
        const firstGroup = first ? parseInt(first, 16) : 0;
        if ((firstGroup >= 0xfc00 && firstGroup <= 0xfdff)
            || (firstGroup >= 0xfe80 && firstGroup <= 0xfebf)
            || (firstGroup >= 0xff00 && firstGroup <= 0xffff)
            || lower.startsWith('64:ff9b:')) return 'private';
        return 'public';
    }
    return null;
}

function _isLoopbackHostname(hostname) {
    const scope = _ipLiteralScope(hostname);
    if (scope !== null) return scope === 'loopback';
    const lower = hostname.toLowerCase().replace(/\.$/, '');
    return lower === 'localhost' || lower.endsWith('.localhost');
}

/**
 * Validate a TUF mirror base URL. HTTPS is required except on loopback hosts,
 * where plain HTTP is allowed for local mirrors and offline tests. Credentials,
 * query strings, fragments, private/non-routable IP literals are refused.
 * Returns the normalized base URL (always ending in `/`).
 */
function parseTufMirrorUrl(raw) {
    if (typeof raw !== 'string' || !raw.trim()) {
        throw new Error(`${DEPSTRUCT_TUF_MIRROR_ENV} is set but empty`);
    }
    const text = raw.trim();
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f]/.test(text)) {
        throw new Error(`${DEPSTRUCT_TUF_MIRROR_ENV} contains control characters`);
    }
    let url;
    try {
        url = new URL(text);
    } catch (e) {
        throw new Error(`${DEPSTRUCT_TUF_MIRROR_ENV} is not a valid URL`);
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
        throw new Error(`${DEPSTRUCT_TUF_MIRROR_ENV} must use https (http is allowed only on loopback hosts)`);
    }
    if (url.username || url.password) throw new Error(`${DEPSTRUCT_TUF_MIRROR_ENV} must not carry credentials`);
    if (url.search || url.hash) throw new Error(`${DEPSTRUCT_TUF_MIRROR_ENV} must not carry a query string or fragment`);
    const host = url.hostname;
    if (!host) throw new Error(`${DEPSTRUCT_TUF_MIRROR_ENV} has no host`);
    const scope = _ipLiteralScope(host);
    if (scope === 'private') {
        throw new Error(`${DEPSTRUCT_TUF_MIRROR_ENV} refuses private, link-local or metadata IP literal ${host}`);
    }
    const loopback = _isLoopbackHostname(host);
    if (url.protocol === 'http:' && !loopback) {
        throw new Error(`${DEPSTRUCT_TUF_MIRROR_ENV} allows http only on loopback hosts; use https for ${host}`);
    }
    let pathname = url.pathname || '/';
    if (!pathname.endsWith('/')) pathname += '/';
    const base = new URL(`${url.protocol}//${url.host}${pathname}`);
    if (base.origin !== url.origin) throw new Error(`${DEPSTRUCT_TUF_MIRROR_ENV} base URL escaped its origin`);
    return base.toString();
}

function _parseTufMirrorTimeout(env) {
    if (!Object.prototype.hasOwnProperty.call(env, DEPSTRUCT_TUF_MIRROR_TIMEOUT_MS_ENV)) return TUF_MIRROR_DEFAULT_TIMEOUT_MS;
    const raw = env[DEPSTRUCT_TUF_MIRROR_TIMEOUT_MS_ENV];
    if (typeof raw !== 'string' || !/^\d+$/.test(raw.trim())) {
        throw new Error(`${DEPSTRUCT_TUF_MIRROR_TIMEOUT_MS_ENV} must be an integer between ${TUF_MIRROR_MIN_TIMEOUT_MS} and ${TUF_MIRROR_MAX_TIMEOUT_MS} milliseconds`);
    }
    const value = Number(raw.trim());
    if (!Number.isInteger(value) || value < TUF_MIRROR_MIN_TIMEOUT_MS || value > TUF_MIRROR_MAX_TIMEOUT_MS) {
        throw new Error(`${DEPSTRUCT_TUF_MIRROR_TIMEOUT_MS_ENV} must be between ${TUF_MIRROR_MIN_TIMEOUT_MS} and ${TUF_MIRROR_MAX_TIMEOUT_MS} milliseconds`);
    }
    return value;
}

/** Bounded GET of one remote TUF metadata file; redirects and oversized bodies refuse. */
function fetchTufUrl(url, opts = {}) {
    const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? Math.floor(opts.timeoutMs) : TUF_MIRROR_DEFAULT_TIMEOUT_MS;
    const maxBytes = Number.isInteger(opts.maxBytes) && opts.maxBytes > 0 ? opts.maxBytes : TUF_MIRROR_MAX_BYTES;
    return new Promise((resolve) => {
        let parsed;
        try {
            parsed = url instanceof URL ? url : new URL(String(url));
        } catch (e) {
            resolve({ error: 'invalid TUF mirror URL' });
            return;
        }
        const mod = parsed.protocol === 'https:' ? require('https') : parsed.protocol === 'http:' ? require('http') : null;
        if (!mod) {
            resolve({ error: `unsupported TUF mirror protocol ${parsed.protocol}` });
            return;
        }
        let settled = false;
        let timer = null;
        let req = null;
        const done = (value) => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            resolve(value);
        };
        const fail = (message, status) => {
            if (req) req.destroy();
            const out = { error: message };
            if (Number.isInteger(status)) out.status = status;
            done(out);
        };
        const headers = { accept: 'application/json', 'user-agent': 'vant-depstruct-tuf' };
        if (isPlainObject(opts.headers)) {
            for (const [name, value] of Object.entries(opts.headers)) {
                if (typeof value === 'string') headers[name.toLowerCase()] = value;
            }
        }
        try {
            req = mod.get(parsed, { headers, agent: false }, (res) => {
                const status = Number(res.statusCode);
                if (status === 304) {
                    res.resume();
                    if (opts.conditional === true && Buffer.isBuffer(opts.cacheHit)) {
                        done({ status: 304, notModified: true, headers: res.headers });
                    } else {
                        fail('TUF mirror answered HTTP 304 without a conditional request and cached body — refused', 304);
                    }
                    return;
                }
                if (status >= 300 && status < 400) {
                    res.resume();
                    fail(`TUF mirror answered HTTP ${status}${res.headers.location ? ' redirect to ' + String(res.headers.location).slice(0, 120) : ''} — redirects are refused`);
                    return;
                }
                if (status !== 200) {
                    res.resume();
                    fail(`TUF mirror answered HTTP ${status}`, status);
                    return;
                }
                const declared = Number(res.headers['content-length']);
                if (Number.isFinite(declared) && declared > maxBytes) {
                    fail(`TUF mirror response declared ${declared} bytes — exceeds the ${maxBytes}-byte limit`);
                    return;
                }
                const chunks = [];
                let total = 0;
                res.on('data', (chunk) => {
                    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                    total += bytes.length;
                    if (total > maxBytes) {
                        fail(`TUF mirror response exceeded the ${maxBytes}-byte limit`);
                        return;
                    }
                    chunks.push(bytes);
                });
                res.on('aborted', () => fail('TUF mirror response aborted'));
                res.on('error', (e) => fail(`TUF mirror response error: ${(e && e.message) || e}`));
                res.on('end', () => {
                    if (settled) return;
                    done({ bytes: Buffer.concat(chunks, total), headers: res.headers });
                });
            });
        } catch (e) {
            done({ error: `TUF mirror request failed: ${(e && e.message) || e}` });
            return;
        }
        timer = setTimeout(() => fail(`TUF mirror did not answer within ${timeoutMs}ms`), timeoutMs);
        req.on('error', (e) => done({ error: `TUF mirror request failed: ${(e && e.message) || e}` }));
    });
}

/** Fetch one mirror URL with optional ETag/Last-Modified conditional cache. */
async function _fetchTufMirrorCached(baseUrl, name, opts, cacheCtx) {
    const url = new URL(name, baseUrl).toString();
    const entry = cacheCtx && cacheCtx.entries ? cacheCtx.entries.get(url) : null;
    const headers = {};
    if (entry && entry.etag) headers['if-none-match'] = entry.etag;
    if (entry && entry.lastModified) headers['if-modified-since'] = entry.lastModified;
    const conditional = Object.keys(headers).length > 0;
    const got = await fetchTufUrl(url, { ...opts, headers, conditional, cacheHit: conditional ? entry.body : null });
    if (got.error) return { error: got.error, status: got.status, url };
    if (got.notModified) {
        if (!entry || !Buffer.isBuffer(entry.body)) {
            return { error: 'TUF mirror answered HTTP 304 without cached bytes — refused', status: 304, url };
        }
        if (cacheCtx) cacheCtx.next.set(url, entry);
        return { bytes: entry.body, url, notModified: true };
    }
    if (cacheCtx) {
        const clean = (value) => (typeof value === 'string' && value && value.length <= 512
            // eslint-disable-next-line no-control-regex
            && !/[\u0000-\u001f\u007f]/.test(value) ? value : null);
        const etag = clean(got.headers && got.headers.etag);
        const lastModified = clean(got.headers && got.headers['last-modified']);
        if (etag || lastModified) cacheCtx.next.set(url, { etag, lastModified, body: got.bytes });
    }
    return { bytes: got.bytes, url, notModified: false };
}

async function _fetchTufMirrorFile(baseUrl, name, expectedType, opts, parseOpts = {}, cacheCtx = null) {
    const got = await _fetchTufMirrorCached(baseUrl, name, opts, cacheCtx);
    if (got.error) throw new Error(`TUF mirror ${name} fetch failed: ${got.error}`);
    let parsed;
    try {
        parsed = JSON.parse(got.bytes.toString('utf8'));
    } catch (e) {
        throw new Error(`${DEPSTRUCT_TUF_MIRROR_ENV} ${name} is not valid JSON`);
    }
    const metadata = parseTufMetadata(parsed, expectedType, `${DEPSTRUCT_TUF_MIRROR_ENV} ${name}`, parseOpts);
    return { metadata, bytes: got.bytes, path: got.url };
}

/** Load one delegated targets metadata file from the same local directory. */
function _readTufDelegatedLocal(dir, roleName, depth) {
    if (!TUF_DELEGATION_NAME_RE.test(roleName)) throw new Error(`invalid delegated TUF role name ${JSON.stringify(roleName)}`);
    const fileName = `${roleName}.json`;
    const baseDir = path.resolve(dir);
    const filePath = path.resolve(baseDir, fileName);
    if (path.dirname(filePath) !== baseDir) throw new Error(`TUF delegated role ${fileName} escapes its metadata directory`);
    let bytes;
    try {
        bytes = fs.readFileSync(filePath);
    } catch (e) {
        throw new Error(`TUF delegated role ${fileName} is not readable (${(e && (e.code || e.message)) || 'error'})`);
    }
    if (bytes.length > TUF_MIRROR_MAX_BYTES) {
        throw new Error(`TUF delegated role ${fileName} is ${bytes.length} bytes — exceeds the ${TUF_MIRROR_MAX_BYTES}-byte limit`);
    }
    let parsed;
    try {
        parsed = JSON.parse(bytes.toString('utf8'));
    } catch (e) {
        throw new Error(`TUF delegated role ${fileName} is not valid JSON`);
    }
    const metadata = parseTufMetadata(parsed, 'targets', `TUF delegated role ${fileName}`, { delegationDepth: depth });
    return { metadata, bytes, path: filePath };
}

/** Delegated role names declared by one parent, including succinct bins named in snapshot. */
function _tufDelegatedRoleNamesForParent(parentLoaded, snapshotLoaded) {
    const delegations = parentLoaded.metadata.delegations;
    if (!delegations) return [];
    const names = delegations.roles.map((role) => role.name);
    if (delegations.succinctRoles) {
        const snapshotMetadata = snapshotLoaded && snapshotLoaded.metadata ? snapshotLoaded.metadata : null;
        for (const name of _tufSuccinctBinNamesInSnapshot(delegations.succinctRoles, snapshotMetadata)) {
            names.push(name);
        }
    }
    return names;
}

/** Load every locally delegated targets metadata file, bounded by depth and count. */
function _collectTufDelegatedLocal(targetsLoaded, snapshotLoaded = null) {
    const out = new Map();
    const walk = (parentLoaded, depth) => {
        const delegations = parentLoaded.metadata.delegations;
        if (!delegations) return;
        if (depth > TUF_DELEGATION_MAX_DEPTH) {
            throw new Error(`TUF delegated roles exceed the ${TUF_DELEGATION_MAX_DEPTH}-level depth limit`);
        }
        const dir = path.dirname(parentLoaded.path || path.dirname(targetsLoaded.path));
        for (const roleName of _tufDelegatedRoleNamesForParent(parentLoaded, snapshotLoaded)) {
            if (out.has(roleName)) throw new Error(`TUF delegated role ${roleName} is declared more than once — duplicate role names are refused`);
            if (out.size >= TUF_DELEGATION_MAX_ROLES) {
                throw new Error(`TUF delegated roles exceed the ${TUF_DELEGATION_MAX_ROLES}-role limit`);
            }
            const loaded = _readTufDelegatedLocal(dir, roleName, depth + 1);
            out.set(roleName, loaded);
            walk(loaded, depth + 1);
        }
    };
    walk(targetsLoaded, 0);
    return out;
}

/** Fetch every delegated targets metadata file from the mirror, bounded by depth and count. */
async function _fetchTufDelegatedMirror(baseUrl, targetsLoaded, fetchOpts, cacheCtx = null, snapshotLoaded = null) {
    const out = new Map();
    const walk = async (parentLoaded, depth) => {
        const delegations = parentLoaded.metadata.delegations;
        if (!delegations) return;
        if (depth > TUF_DELEGATION_MAX_DEPTH) {
            throw new Error(`TUF delegated roles exceed the ${TUF_DELEGATION_MAX_DEPTH}-level depth limit`);
        }
        for (const roleName of _tufDelegatedRoleNamesForParent(parentLoaded, snapshotLoaded)) {
            if (out.has(roleName)) throw new Error(`TUF delegated role ${roleName} is declared more than once — duplicate role names are refused`);
            if (out.size >= TUF_DELEGATION_MAX_ROLES) {
                throw new Error(`TUF delegated roles exceed the ${TUF_DELEGATION_MAX_ROLES}-role limit`);
            }
            const fileName = `${roleName}.json`;
            const loaded = await _fetchTufMirrorFile(baseUrl, fileName, 'targets', fetchOpts, { delegationDepth: depth + 1 }, cacheCtx);
            out.set(roleName, loaded);
            await walk(loaded, depth + 1);
        }
    };
    await walk(targetsLoaded, 0);
    return out;
}

async function _fetchTufMirrorRootFile(baseUrl, name, opts, cacheCtx = null) {
    const got = await _fetchTufMirrorCached(baseUrl, name, opts, cacheCtx);
    if (got.error) {
        if (got.status === 404) return null;
        throw new Error(`TUF mirror ${name} fetch failed: ${got.error}`);
    }
    let parsed;
    try {
        parsed = JSON.parse(got.bytes.toString('utf8'));
    } catch (e) {
        throw new Error(`${DEPSTRUCT_TUF_MIRROR_ENV} ${name} is not valid JSON`);
    }
    return { root: parseTufRoot(parsed, `${DEPSTRUCT_TUF_MIRROR_ENV} ${name}`), bytes: got.bytes, path: got.url, name };
}

/**
 * Follow a bounded TUF root rotation chain from the mirror. Each revision must
 * satisfy the previous trusted root's threshold, its own threshold, a strictly
 * greater version, expiry and key-continuity rules before it is trusted.
 */
async function _fetchTufRootRotation(baseUrl, roots, opts, cacheCtx = null) {
    const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
    const chain = [roots.current];
    const findings = [];
    const files = [];
    let last = roots.current;
    let updates = 0;
    let firstStep = true;
    while (true) {
        const nextVersion = last.version + 1;
        if (!Number.isSafeInteger(nextVersion)) {
            findings.push({ id: 'provenance:tuf-root', message: 'TUF root version overflow — rotation refused' });
            break;
        }
        if (updates >= TUF_ROOT_MAX_UPDATES) {
            const probeName = `${nextVersion}.root.json`;
            const probe = await _fetchTufMirrorRootFile(baseUrl, probeName, opts, cacheCtx);
            if (probe) {
                findings.push({ id: 'provenance:tuf-root', message: `TUF mirror ${probeName} exceeds the ${TUF_ROOT_MAX_UPDATES}-update root rotation limit — refused` });
            }
            break;
        }
        let fileName = `${nextVersion}.root.json`;
        let got = await _fetchTufMirrorRootFile(baseUrl, fileName, opts, cacheCtx);
        if (!got && firstStep) {
            fileName = 'root.json';
            got = await _fetchTufMirrorRootFile(baseUrl, fileName, opts, cacheCtx);
        }
        firstStep = false;
        if (!got) break;
        files.push(fileName);
        const candidate = got.root;
        if (fileName !== 'root.json' && candidate.version !== nextVersion) {
            findings.push({ id: 'provenance:tuf-root', message: `TUF mirror ${fileName} carries root v${candidate.version} — filename/version binding refused` });
            break;
        }
        if (fileName === 'root.json') {
            if (candidate.version === last.version) break;
            if (candidate.version < last.version) {
                findings.push({ id: 'provenance:tuf-root', message: `TUF mirror root.json v${candidate.version} is below pinned root v${last.version} — rollback refused` });
                break;
            }
        }
        const verdict = verifyTufRoot(candidate, { nowMs, previous: last, label: `TUF root ${fileName}` });
        if (!verdict.ok) {
            findings.push(...verdict.findings);
            break;
        }
        chain.push(candidate);
        last = candidate;
        updates += 1;
    }
    const rotated = chain.length > 1;
    if (rotated) {
        return {
            current: last,
            previous: null,
            rollover: false,
            rotated: true,
            chain,
            rootFiles: files,
            rotationFindings: findings,
            pinPrevious: roots.previous || null,
            pinRollover: roots.rollover === true,
        };
    }
    return { ...roots, rotated: false, chain, rootFiles: files, rotationFindings: findings };
}

/** Fetch timestamp/snapshot/targets metadata from a configured TUF mirror. */
async function fetchTufRemote(env = process.env, opts = {}) {
    const has = (key) => Object.prototype.hasOwnProperty.call(env, key);
    const base = parseTufMirrorUrl(env[DEPSTRUCT_TUF_MIRROR_ENV]);
    const localSet = [DEPSTRUCT_TUF_TIMESTAMP_ENV, DEPSTRUCT_TUF_SNAPSHOT_ENV, DEPSTRUCT_TUF_TARGETS_ENV].filter((name) => has(name));
    if (localSet.length) {
        throw new Error(`${DEPSTRUCT_TUF_MIRROR_ENV} cannot be combined with local TUF metadata pins (${localSet.join(', ')}) — choose a single metadata source`);
    }
    if (!has(DEPSTRUCT_TUF_ROOT_ENV)) {
        throw new Error(`${DEPSTRUCT_TUF_MIRROR_ENV} requires ${DEPSTRUCT_TUF_ROOT_ENV} as the pinned trust anchor`);
    }
    const timeoutMs = _parseTufMirrorTimeout(env);
    let targetsDir = null;
    if (has(DEPSTRUCT_TUF_TARGETS_DIR_ENV)) {
        const rawDir = env[DEPSTRUCT_TUF_TARGETS_DIR_ENV];
        if (typeof rawDir !== 'string' || !rawDir.trim()) throw new Error(`${DEPSTRUCT_TUF_TARGETS_DIR_ENV} is set but empty`);
        targetsDir = path.resolve(rawDir);
    }
    const roots = loadTufRoots(env);
    const { statePath, state } = _loadTufStatePins(env);
    const { cachePath, cache } = _loadTufCache(env);
    const cacheCtx = cache ? { entries: cache.entries, next: new Map() } : null;
    const maxBytes = Number.isInteger(opts.maxBytes) && opts.maxBytes > 0 ? opts.maxBytes : TUF_MIRROR_MAX_BYTES;
    const fetchOpts = { timeoutMs, maxBytes };
    const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
    const effectiveRoots = await _fetchTufRootRotation(base, roots, { timeoutMs, maxBytes, nowMs }, cacheCtx);
    for (const type of ['timestamp', 'snapshot', 'targets']) {
        if (!effectiveRoots.current.roles || !effectiveRoots.current.roles[type]) {
            throw new Error(`${DEPSTRUCT_TUF_ROOT_ENV} has no signed.roles.${type} role — TUF ${type} metadata cannot be verified`);
        }
    }
    const timestamp = await _fetchTufMirrorFile(base, 'timestamp.json', 'timestamp', fetchOpts, {}, cacheCtx);
    const snapshot = await _fetchTufMirrorFile(base, 'snapshot.json', 'snapshot', fetchOpts, {}, cacheCtx);
    const targets = await _fetchTufMirrorFile(base, 'targets.json', 'targets', fetchOpts, {}, cacheCtx);
    const delegated = await _fetchTufDelegatedMirror(base, targets, fetchOpts, cacheCtx, snapshot);
    const files = [
        ...(effectiveRoots.rootFiles || []),
        'timestamp.json', 'snapshot.json', 'targets.json',
        ...[...delegated.keys()].map((name) => `${name}.json`),
    ];
    return {
        roots: effectiveRoots,
        updates: { timestamp, snapshot, targets, delegated },
        state,
        statePath,
        cachePath,
        cacheEntries: cacheCtx ? cacheCtx.next : null,
        targetsDir,
        remote: { url: base, timeoutMs, maxBytes, files },
    };
}

/** Async TUF pin loader: remote mirror when configured, else the local pin loader. */
async function loadTufPinsAsync(env = process.env, opts = {}) {
    if (Object.prototype.hasOwnProperty.call(env, DEPSTRUCT_TUF_MIRROR_ENV)) return fetchTufRemote(env, opts);
    return loadTufPins(env);
}

/**
 * Verify loaded TUF pins: root threshold/expiry/rollover, local timestamp ->
 * snapshot -> targets role thresholds/expiry/version/hash/length chain, and the
 * persisted version floor for every role verified in this run.
 * Returns { ok, findings: [{ id, message }], verifiedVersions }.
 */
function verifyTufPins(pins, opts = {}) {
    if (!pins) return { ok: true, findings: [], verifiedVersions: null };
    const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
    const findings = [];
    const roots = pins.roots;
    if (Array.isArray(roots.rotationFindings) && roots.rotationFindings.length) {
        findings.push(...roots.rotationFindings);
    }
    if (Array.isArray(roots.chain) && roots.chain.length > 1) {
        const firstResult = verifyTufRoot(roots.chain[0], {
            nowMs,
            previous: roots.pinPrevious || null,
            label: roots.pinRollover ? 'current TUF root' : 'TUF root',
        });
        findings.push(...firstResult.findings);
        for (let i = 1; i < roots.chain.length; i++) {
            const step = verifyTufRoot(roots.chain[i], {
                nowMs,
                previous: roots.chain[i - 1],
                label: i === roots.chain.length - 1 ? `remote TUF root v${roots.chain[i].version}` : `TUF root v${roots.chain[i].version}`,
            });
            findings.push(...step.findings);
        }
    } else {
        const rootResult = verifyTufRoot(roots.current, {
            nowMs,
            previous: roots.previous || null,
            label: roots.rollover ? 'current TUF root' : 'TUF root',
        });
        findings.push(...rootResult.findings);
    }
    const verifiedVersions = { root: roots.current.version };
    const verifiedDelegatedVersions = {};
    if (pins.updates) {
        const root = roots.current;
        const timestamp = pins.updates.timestamp;
        const snapshot = pins.updates.snapshot;
        const targets = pins.updates.targets;
        for (const [type, loaded] of [['timestamp', timestamp], ['snapshot', snapshot], ['targets', targets]]) {
            const metadata = loaded.metadata;
            const role = root.roles[type];
            if (!role) {
                findings.push({ id: `provenance:tuf-${type}`, message: `TUF root v${root.version} defines no ${type} role` });
                continue;
            }
            verifiedVersions[type] = metadata.version;
            const label = `TUF ${type}`;
            if (nowMs >= metadata.expiresMs) {
                findings.push({ id: `provenance:tuf-${type}`, message: `${label} v${metadata.version} expired at ${metadata.expires} (checked ${new Date(nowMs).toISOString()})` });
            }
            const threshold = _verifyTufThreshold(metadata, root.keys, role.keyids, role.threshold);
            if (!threshold.ok) {
                findings.push({ id: `provenance:tuf-${type}`, message: `${label} v${metadata.version} signature threshold not met: ${threshold.valid.length} valid distinct signature(s) for threshold ${threshold.threshold} (authorized ${threshold.authorized}, bad ${threshold.bad}, unknown ${threshold.unknown}, malformed ${threshold.malformed})` });
            }
        }
        const checkMetaEntry = (entry, parentLabel, childName, childLoaded) => {
            const child = childLoaded.metadata;
            if (entry.version !== child.version) {
                findings.push({ id: 'provenance:tuf-chain', message: `${parentLabel} names ${childName} v${entry.version} but the file is v${child.version} — version binding refused` });
            }
            if (entry.length !== childLoaded.bytes.length) {
                findings.push({ id: 'provenance:tuf-chain', message: `${parentLabel} names ${childName} length ${entry.length} but the file is ${childLoaded.bytes.length} bytes — length binding refused` });
            }
            const actual = crypto.createHash('sha256').update(childLoaded.bytes).digest('hex');
            if (entry.sha256 !== actual) {
                findings.push({ id: 'provenance:tuf-chain', message: `${parentLabel} names ${childName} sha256 ${entry.sha256} but the file hash is ${actual} — hash binding refused` });
            }
        };
        const checkBinding = (parentMetadata, parentLabel, childName, childLoaded) => {
            const entry = parentMetadata.meta && parentMetadata.meta[childName];
            if (!entry) return;
            checkMetaEntry(entry, parentLabel, childName, childLoaded);
        };
        checkBinding(timestamp.metadata, 'TUF timestamp', 'snapshot.json', snapshot);
        checkBinding(snapshot.metadata, 'TUF snapshot', 'targets.json', targets);

        const delegated = pins.updates.delegated instanceof Map ? pins.updates.delegated : new Map();
        const seenDelegated = new Set();
        const checkDelegations = (parentLoaded, parentLabel, depth) => {
            const delegations = parentLoaded.metadata.delegations;
            if (!delegations) return;
            if (depth > TUF_DELEGATION_MAX_DEPTH) {
                findings.push({ id: 'provenance:tuf-delegation', message: `${parentLabel} delegations exceed the ${TUF_DELEGATION_MAX_DEPTH}-level depth limit — refused` });
                return;
            }
            for (const role of delegations.roles) {
                const file = `${role.name}.json`;
                const roleLabel = `TUF delegated role ${role.name}`;
                const loaded = delegated.get(role.name);
                if (!loaded) {
                    findings.push({ id: 'provenance:tuf-delegation', message: `${parentLabel} delegates role ${role.name} but ${file} metadata is missing — delegation refused` });
                    continue;
                }
                if (seenDelegated.has(role.name)) {
                    findings.push({ id: 'provenance:tuf-delegation', message: `${roleLabel} is declared more than once — duplicate delegated role refused` });
                    continue;
                }
                if (seenDelegated.size >= TUF_DELEGATION_MAX_ROLES) {
                    findings.push({ id: 'provenance:tuf-delegation', message: `${parentLabel} delegations exceed the ${TUF_DELEGATION_MAX_ROLES}-role limit — refused` });
                    continue;
                }
                seenDelegated.add(role.name);
                const metadata = loaded.metadata;
                verifiedDelegatedVersions[role.name] = metadata.version;
                if (nowMs >= metadata.expiresMs) {
                    findings.push({ id: 'provenance:tuf-delegation', message: `${roleLabel} v${metadata.version} expired at ${metadata.expires} (checked ${new Date(nowMs).toISOString()})` });
                }
                const threshold = _verifyTufThreshold(metadata, delegations.keys, role.keyids, role.threshold);
                if (!threshold.ok) {
                    findings.push({ id: 'provenance:tuf-delegation', message: `${roleLabel} v${metadata.version} signature threshold not met: ${threshold.valid.length} valid distinct signature(s) for threshold ${threshold.threshold} (authorized ${threshold.authorized}, bad ${threshold.bad}, unknown ${threshold.unknown}, malformed ${threshold.malformed})` });
                }
                const metaEntry = snapshot.metadata.meta && snapshot.metadata.meta[file];
                if (!metaEntry) {
                    findings.push({ id: 'provenance:tuf-chain', message: `TUF snapshot does not name delegated metadata ${file} — chain binding refused` });
                } else {
                    checkMetaEntry(metaEntry, 'TUF snapshot', file, loaded);
                }
                if (metadata.targets) {
                    for (const targetName of Object.keys(metadata.targets)) {
                        if (!tufDelegationAllowsTarget(role, targetName)) {
                            findings.push({ id: 'provenance:tuf-delegation', message: `${roleLabel} lists target ${JSON.stringify(targetName)} outside its delegated paths/hash prefixes — path restriction refused` });
                        }
                    }
                }
                checkDelegations(loaded, roleLabel, depth + 1);
            }
            if (delegations.succinctRoles) {
                const succinct = delegations.succinctRoles;
                const bins = [];
                for (const [name, loaded] of delegated) {
                    if (_isTufSuccinctBinRoleName(succinct, name)) bins.push([name, loaded]);
                }
                bins.sort((a, b) => a[0].localeCompare(b[0]));
                if (!bins.length) {
                    findings.push({ id: 'provenance:tuf-delegation', message: `${parentLabel} declares succinct_roles ${succinct.namePrefix} but no succinct bin metadata files are present — delegation refused` });
                }
                for (const [name, loaded] of bins) {
                    const file = `${name}.json`;
                    const roleLabel = `TUF succinct role ${name}`;
                    if (seenDelegated.has(name)) {
                        findings.push({ id: 'provenance:tuf-delegation', message: `${roleLabel} is declared more than once — duplicate delegated role refused` });
                        continue;
                    }
                    if (seenDelegated.size >= TUF_DELEGATION_MAX_ROLES) {
                        findings.push({ id: 'provenance:tuf-delegation', message: `${parentLabel} delegations exceed the ${TUF_DELEGATION_MAX_ROLES}-role limit — refused` });
                        continue;
                    }
                    seenDelegated.add(name);
                    const metadata = loaded.metadata;
                    verifiedDelegatedVersions[name] = metadata.version;
                    if (nowMs >= metadata.expiresMs) {
                        findings.push({ id: 'provenance:tuf-delegation', message: `${roleLabel} v${metadata.version} expired at ${metadata.expires} (checked ${new Date(nowMs).toISOString()})` });
                    }
                    const threshold = _verifyTufThreshold(metadata, delegations.keys, succinct.keyids, succinct.threshold);
                    if (!threshold.ok) {
                        findings.push({ id: 'provenance:tuf-delegation', message: `${roleLabel} v${metadata.version} signature threshold not met: ${threshold.valid.length} valid distinct signature(s) for threshold ${threshold.threshold} (authorized ${threshold.authorized}, bad ${threshold.bad}, unknown ${threshold.unknown}, malformed ${threshold.malformed})` });
                    }
                    const metaEntry = snapshot.metadata.meta && snapshot.metadata.meta[file];
                    if (!metaEntry) {
                        findings.push({ id: 'provenance:tuf-chain', message: `TUF snapshot does not name delegated metadata ${file} — chain binding refused` });
                    } else {
                        checkMetaEntry(metaEntry, 'TUF snapshot', file, loaded);
                    }
                    if (metadata.targets) {
                        for (const targetName of Object.keys(metadata.targets)) {
                            const expected = tufSuccinctRoleName(succinct, targetName);
                            if (expected !== name) {
                                findings.push({ id: 'provenance:tuf-delegation', message: `${roleLabel} lists target ${JSON.stringify(targetName)} outside its hash bin ${expected} — path-hash bin routing refused` });
                            }
                        }
                    }
                    checkDelegations(loaded, roleLabel, depth + 1);
                }
            }
        };
        checkDelegations(targets, 'TUF targets', 0);
    }
    if (pins.state) {
        for (const [role, floor] of Object.entries(pins.state.versions)) {
            const current = verifiedVersions[role];
            if (current === undefined) continue;
            if (current < floor) {
                findings.push({ id: 'provenance:tuf-rollback', message: `TUF ${role} v${current} is below persisted state floor v${floor} — rollback refused` });
            }
        }
        for (const [role, floor] of Object.entries(pins.state.delegated || {})) {
            const current = verifiedDelegatedVersions[role];
            if (current === undefined) continue;
            if (current < floor) {
                findings.push({ id: 'provenance:tuf-rollback', message: `TUF delegated role ${role} v${current} is below persisted state floor v${floor} — rollback refused` });
            }
        }
    }
    return { ok: findings.length === 0, findings, verifiedVersions, verifiedDelegatedVersions };
}

/** Human/legend summary for the configured TUF pin set. */
function tufSummaryText(pins, check, opts = {}) {
    if (!pins) return null;
    const publisherPinned = opts && opts.publisherIdentitiesPinned === true;
    if (!check || !check.ok) {
        return pins.remote
            ? `TUF metadata verification failed (see findings); ${publisherPinned ? 'publisher identity pins configured for new deps' : 'publisher-signed provenance not verified'}`
            : 'TUF metadata verification failed (see findings); remote TUF update metadata not verified';
    }
    const parts = [];
    const rotated = pins.roots.rotated === true && Array.isArray(pins.roots.chain) && pins.roots.chain.length > 1;
    if (rotated) {
        parts.push(`TUF root metadata threshold + remote rotation v${pins.roots.chain[0].version}→v${pins.roots.current.version} verified`);
    } else if (pins.roots.rollover) parts.push('TUF root metadata threshold + explicit current/previous rollover verified');
    else parts.push('TUF root metadata threshold verified');
    if (pins.updates) {
        parts.push(pins.remote
            ? 'remote TUF timestamp/snapshot/targets metadata fetched from mirror + hash/length chain verified'
            : 'local TUF timestamp/snapshot/targets metadata + hash/length chain verified');
        if (pins.updates.delegated instanceof Map && pins.updates.delegated.size > 0) {
            const count = pins.updates.delegated.size;
            parts.push(`${count} delegated targets role${count === 1 ? '' : 's'} verified`);
        }
        if (pins.targetsDir && check.targetCheck) {
            const count = Array.isArray(check.targetCheck.fetched) ? check.targetCheck.fetched.length : 0;
            parts.push(`${count} TUF target artifact${count === 1 ? '' : 's'} fetched + length/hash verified`);
        }
    }
    if (pins.state) parts.push('persisted TUF version state floor enforced');
    if (publisherPinned) parts.push('publisher identity pins enforced for new deps');
    const missing = [];
    if (!pins.updates) missing.push('remote TUF update metadata');
    else {
        if (!pins.remote) missing.push('remote TUF network fetch');
        if (!pins.targetsDir) missing.push('TUF target artifact fetch');
    }
    if (!pins.state) missing.push('persisted rollback state');
    if (!publisherPinned) missing.push('publisher-signed provenance');
    if (!missing.length) return parts.join(' + ');
    const tail = missing.length > 1 ? missing.slice(0, -1).join(', ') + ' and ' + missing[missing.length - 1] : missing[0];
    return parts.join(' + ') + '; ' + tail + ' not verified';
}

/** Atomically persist conditional-request validators and bodies after a clean pass. */
function writeTufCache(cachePath, entries) {
    if (!(entries instanceof Map) || entries.size === 0) return { written: false, entries: 0 };
    if (entries.size > TUF_CACHE_MAX_ENTRIES) {
        throw new Error(`${DEPSTRUCT_TUF_CACHE_ENV} exceeds the ${TUF_CACHE_MAX_ENTRIES}-entry limit`);
    }
    const out = {};
    for (const [url, entry] of entries) {
        // eslint-disable-next-line no-control-regex
        if (typeof url !== 'string' || !/^https?:\/\//.test(url) || url.length > 2048 || /[\u0000-\u001f\u007f]/.test(url)) {
            throw new Error(`${DEPSTRUCT_TUF_CACHE_ENV} has an invalid entry URL`);
        }
        if (!entry || !Buffer.isBuffer(entry.body) || entry.body.length === 0 || entry.body.length > TUF_MIRROR_MAX_BYTES) {
            throw new Error(`${DEPSTRUCT_TUF_CACHE_ENV} entry ${JSON.stringify(url)} has an invalid body`);
        }
        const etag = entry.etag === undefined || entry.etag === null ? null : entry.etag;
        const lastModified = entry.lastModified === undefined || entry.lastModified === null ? null : entry.lastModified;
        if (!etag && !lastModified) throw new Error(`${DEPSTRUCT_TUF_CACHE_ENV} entry ${JSON.stringify(url)} needs etag or lastModified`);
        for (const value of [etag, lastModified]) {
            // eslint-disable-next-line no-control-regex
            if (value !== null && (typeof value !== 'string' || !value || value.length > 512 || /[\u0000-\u001f\u007f]/.test(value))) {
                throw new Error(`${DEPSTRUCT_TUF_CACHE_ENV} entry ${JSON.stringify(url)} has an invalid validator`);
            }
        }
        out[url] = { etag, lastModified, body: entry.body.toString('base64') };
    }
    const body = { schema: TUF_CACHE_SCHEMA, entries: out, updatedAt: new Date().toISOString() };
    const text = JSON.stringify(body, null, 2) + '\n';
    if (Buffer.byteLength(text) > TUF_CACHE_MAX_BYTES) {
        throw new Error(`${DEPSTRUCT_TUF_CACHE_ENV} ${cachePath} would exceed the ${TUF_CACHE_MAX_BYTES}-byte limit`);
    }
    let tmp = null;
    try {
        fs.mkdirSync(path.dirname(cachePath), { recursive: true });
        tmp = `${cachePath}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
        fs.writeFileSync(tmp, text);
        fs.renameSync(tmp, cachePath);
    } catch (e) {
        if (tmp) { try { fs.unlinkSync(tmp); } catch (e2) { /* best effort */ } }
        throw new Error(`${DEPSTRUCT_TUF_CACHE_ENV} ${cachePath} could not be written (${(e && (e.code || e.message)) || 'error'})`);
    }
    return { written: true, entries: entries.size };
}

/** Atomically persist the highest verified TUF versions (create/update only). */
function writeTufState(statePath, verifiedVersions, existingState, verifiedDelegatedVersions) {
    const merged = Object.assign({}, existingState ? existingState.versions : {});
    const mergedDelegated = Object.assign({}, existingState && existingState.delegated ? existingState.delegated : {});
    let changed = !existingState;
    for (const [role, version] of Object.entries(verifiedVersions || {})) {
        if (!Number.isInteger(version) || version < 1) continue;
        if (merged[role] === undefined || version > merged[role]) {
            merged[role] = version;
            changed = true;
        }
    }
    for (const [role, version] of Object.entries(verifiedDelegatedVersions || {})) {
        if (!Number.isInteger(version) || version < 1) continue;
        if (!TUF_DELEGATION_NAME_RE.test(role) || role.includes('..') || TUF_ROLES.includes(role)) continue;
        if (mergedDelegated[role] === undefined || version > mergedDelegated[role]) {
            mergedDelegated[role] = version;
            changed = true;
        }
    }
    if (Object.keys(mergedDelegated).length > TUF_DELEGATION_MAX_ROLES) {
        throw new Error(`${DEPSTRUCT_TUF_STATE_ENV} delegated version floors exceed the ${TUF_DELEGATION_MAX_ROLES}-role limit`);
    }
    if (!changed) return { written: false, versions: merged, delegated: mergedDelegated };
    const body = {
        schema: TUF_STATE_SCHEMA,
        versions: merged,
        delegated: mergedDelegated,
        updatedAt: new Date().toISOString(),
    };
    let tmp = null;
    try {
        fs.mkdirSync(path.dirname(statePath), { recursive: true });
        tmp = `${statePath}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
        fs.writeFileSync(tmp, JSON.stringify(body, null, 2) + '\n');
        fs.renameSync(tmp, statePath);
    } catch (e) {
        if (tmp) { try { fs.unlinkSync(tmp); } catch (e2) { /* best effort */ } }
        throw new Error(`${DEPSTRUCT_TUF_STATE_ENV} ${statePath} could not be written (${(e && (e.code || e.message)) || 'error'})`);
    }
    return { written: true, versions: merged, delegated: mergedDelegated };
}

/** Validate one target path as a safe relative path under the target directory. */
function _validateTufTargetName(name, label = 'TUF target') {
    if (typeof name !== 'string' || !name || name.length > 256) {
        throw new Error(`${label} name must be a non-empty relative path up to 256 characters`);
    }
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f]/.test(name)) throw new Error(`${label} name contains control characters`);
    if (name.startsWith('/') || name.includes('\\') || /^[A-Za-z]:/.test(name)) {
        throw new Error(`${label} name must be a relative path without absolute or drive prefixes`);
    }
    if (name.includes('?') || name.includes('#')) {
        throw new Error(`${label} name must not carry query or fragment characters`);
    }
    const parts = name.split('/');
    if (parts.some((part) => !part || part === '.' || part === '..')) {
        throw new Error(`${label} name must not carry empty, . or .. path segments`);
    }
    return name;
}

/** Resolve a safe destination under the targets directory, refusing symlink escapes. */
function _prepareTufTargetDestination(rootDir, targetName) {
    _validateTufTargetName(targetName);
    const rootAbs = path.resolve(rootDir);
    let rootStat = null;
    try {
        rootStat = fs.lstatSync(rootAbs);
    } catch (e) {
        if (!e || e.code !== 'ENOENT') {
            throw new Error(`${DEPSTRUCT_TUF_TARGETS_DIR_ENV} ${rootDir} is not accessible (${(e && (e.code || e.message)) || 'error'})`);
        }
    }
    if (!rootStat) {
        fs.mkdirSync(rootAbs, { recursive: true });
    } else if (!rootStat.isSymbolicLink() && !rootStat.isDirectory()) {
        throw new Error(`${DEPSTRUCT_TUF_TARGETS_DIR_ENV} ${rootDir} is not a directory`);
    }
    let rootReal;
    try {
        rootReal = fs.realpathSync(rootAbs);
    } catch (e) {
        throw new Error(`${DEPSTRUCT_TUF_TARGETS_DIR_ENV} ${rootDir} is not a readable directory (${(e && (e.code || e.message)) || 'error'})`);
    }
    const parts = targetName.split('/');
    let cur = rootReal;
    for (let i = 0; i < parts.length - 1; i++) {
        cur = path.join(cur, parts[i]);
        let st = null;
        try {
            st = fs.lstatSync(cur);
        } catch (e) {
            if (!e || e.code !== 'ENOENT') throw new Error(`${DEPSTRUCT_TUF_TARGETS_DIR_ENV} target path could not be prepared (${(e && (e.code || e.message)) || 'error'})`);
        }
        if (st) {
            if (st.isSymbolicLink() || !st.isDirectory()) {
                throw new Error(`${DEPSTRUCT_TUF_TARGETS_DIR_ENV} target ${JSON.stringify(targetName)} traverses a symlink or non-directory`);
            }
        } else {
            fs.mkdirSync(cur);
        }
    }
    const dest = path.join(rootReal, ...parts);
    const rel = path.relative(rootReal, dest);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
        throw new Error(`${DEPSTRUCT_TUF_TARGETS_DIR_ENV} target ${JSON.stringify(targetName)} escapes the targets directory`);
    }
    let finalStat = null;
    try {
        finalStat = fs.lstatSync(dest);
    } catch (e) {
        if (!e || e.code !== 'ENOENT') throw new Error(`${DEPSTRUCT_TUF_TARGETS_DIR_ENV} target path could not be inspected (${(e && (e.code || e.message)) || 'error'})`);
    }
    if (finalStat && (finalStat.isSymbolicLink() || finalStat.isDirectory())) {
        throw new Error(`${DEPSTRUCT_TUF_TARGETS_DIR_ENV} target ${JSON.stringify(targetName)} must not be a symlink or directory`);
    }
    return dest;
}

/** Write one verified target artifact atomically after the safe-path checks. */
function _writeTufTargetAtomic(rootDir, targetName, bytes) {
    const dest = _prepareTufTargetDestination(rootDir, targetName);
    const tmp = path.join(path.dirname(dest), `.vant-tuf-target.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
    let fd = null;
    try {
        fd = fs.openSync(tmp, 'wx', 0o600);
        fs.writeFileSync(fd, bytes);
        fs.fsyncSync(fd);
        fs.closeSync(fd);
        fd = null;
        fs.renameSync(tmp, dest);
    } catch (e) {
        if (fd !== null) { try { fs.closeSync(fd); } catch (e2) { /* best effort */ } }
        try { fs.unlinkSync(tmp); } catch (e2) { /* best effort */ }
        throw new Error(`${DEPSTRUCT_TUF_TARGETS_DIR_ENV} target ${JSON.stringify(targetName)} could not be written (${(e && (e.code || e.message)) || 'error'})`);
    }
}

/** Collect and validate target descriptors from verified targets metadata. */
function _collectTufTargetDescriptors(pins) {
    const sources = [['TUF targets', pins.updates.targets.metadata]];
    if (pins.updates.delegated instanceof Map) {
        for (const [name, loaded] of pins.updates.delegated) {
            sources.push([`TUF delegated role ${name}`, loaded.metadata]);
        }
    }
    const map = new Map();
    for (const [label, metadata] of sources) {
        const targets = metadata && isPlainObject(metadata.targets) ? metadata.targets : {};
        for (const [targetName, desc] of Object.entries(targets)) {
            _validateTufTargetName(targetName, `${label} target`);
            const canonical = _canonicalJson(desc);
            const existing = map.get(targetName);
            if (existing && existing.canonical !== canonical) {
                throw new Error(`TUF target ${JSON.stringify(targetName)} has conflicting descriptors across roles — target fetch refused`);
            }
            if (!existing) map.set(targetName, { name: targetName, desc, canonical });
        }
    }
    if (map.size > TUF_TARGETS_MAX_FILES) {
        throw new Error(`${DEPSTRUCT_TUF_TARGETS_DIR_ENV} target collection exceeds the ${TUF_TARGETS_MAX_FILES}-file limit`);
    }
    return [...map.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Fetch, verify and atomically write target artifacts from the verified mirror. */
async function fetchTufTargets(pins, opts = {}) {
    if (!pins || !pins.targetsDir) return { ok: true, findings: [], fetched: [] };
    if (!pins.remote || !pins.updates) {
        throw new Error(`${DEPSTRUCT_TUF_TARGETS_DIR_ENV} requires a verified remote TUF mirror`);
    }
    const descriptors = _collectTufTargetDescriptors(pins);
    const findings = [];
    const fetched = [];
    const base = new URL(pins.remote.url);
    const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
        ? opts.timeoutMs : pins.remote.timeoutMs;
    let totalDeclared = 0;
    for (const { name, desc } of descriptors) {
        const label = `TUF target ${JSON.stringify(name)}`;
        if (!Number.isInteger(desc.length) || desc.length < 0) {
            findings.push({ id: 'provenance:tuf-target', message: `${label} has no declared length — target verification refused` });
            continue;
        }
        if (desc.length > TUF_TARGET_MAX_BYTES) {
            throw new Error(`${DEPSTRUCT_TUF_TARGETS_DIR_ENV} ${label} declares ${desc.length} bytes — exceeds the ${TUF_TARGET_MAX_BYTES}-byte limit`);
        }
        totalDeclared += desc.length;
        if (totalDeclared > TUF_TARGETS_MAX_TOTAL_BYTES) {
            throw new Error(`${DEPSTRUCT_TUF_TARGETS_DIR_ENV} target set declares ${totalDeclared} bytes — exceeds the ${TUF_TARGETS_MAX_TOTAL_BYTES}-byte total limit`);
        }
        const hashes = isPlainObject(desc.hashes) ? desc.hashes : {};
        const supported = ['sha256', 'sha384', 'sha512'].filter((alg) => Object.prototype.hasOwnProperty.call(hashes, alg));
        if (!supported.length) {
            findings.push({ id: 'provenance:tuf-target', message: `${label} declares no supported sha256/sha384/sha512 hash — target verification refused` });
            continue;
        }
        let badHash = null;
        for (const alg of supported) {
            const want = alg === 'sha256' ? 64 : alg === 'sha384' ? 96 : 128;
            if (typeof hashes[alg] !== 'string' || !new RegExp('^[0-9a-fA-F]{' + want + '}$').test(hashes[alg])) {
                badHash = alg;
                break;
            }
        }
        if (badHash) {
            findings.push({ id: 'provenance:tuf-target', message: `${label} has a malformed ${badHash} hash — target verification refused` });
            continue;
        }
        let url;
        try {
            url = new URL(name, base);
        } catch (e) {
            throw new Error(`TUF target ${JSON.stringify(name)} URL is not parseable — refused`);
        }
        if (url.origin !== base.origin || !url.pathname.startsWith(base.pathname) || url.search || url.hash) {
            throw new Error(`TUF target ${JSON.stringify(name)} URL escapes the TUF mirror base — refused`);
        }
        const got = await fetchTufUrl(url.toString(), {
            timeoutMs,
            maxBytes: TUF_TARGET_MAX_BYTES,
            headers: { accept: '*/*' },
        });
        if (got.error) {
            throw new Error(`TUF target ${JSON.stringify(name)} fetch failed: ${got.error}`);
        }
        let mismatch = false;
        if (got.bytes.length !== desc.length) {
            findings.push({ id: 'provenance:tuf-target', message: `${label} length mismatch: metadata declares ${desc.length} bytes but fetched ${got.bytes.length} — target refused` });
            mismatch = true;
        }
        for (const alg of supported) {
            const actual = crypto.createHash(alg).update(got.bytes).digest('hex');
            const expected = hashes[alg].toLowerCase();
            if (actual !== expected) {
                findings.push({ id: 'provenance:tuf-target', message: `${label} ${alg} mismatch: metadata declares ${expected} but fetched ${actual} — target refused` });
                mismatch = true;
            }
        }
        if (mismatch) continue;
        _writeTufTargetAtomic(pins.targetsDir, name, got.bytes);
        fetched.push(name);
    }
    return { ok: findings.length === 0, findings, fetched };
}

function _verifyRegistrySignature(keyObject, data, signatureBytes) {
    for (const dsaEncoding of ['der', 'ieee-p1363']) {
        try {
            if (crypto.verify('sha256', data, { key: keyObject, dsaEncoding }, signatureBytes)) return true;
        } catch (e) { /* try the next signature encoding */ }
    }
    return false;
}

function _chainIssuedBy(child, issuer) {
    if (!child || !issuer || !issuer.ca) return false;
    try {
        return child.checkIssued(issuer) && child.verify(issuer.publicKey);
    } catch (e) {
        return false;
    }
}

function _parseTrustRootCert(raw, label) {
    const bytes = decodeBase64Strict(raw);
    if (!bytes) throw new Error(`${label} has no valid base64 rawBytes`);
    try {
        return new crypto.X509Certificate(bytes);
    } catch (e) {
        throw new Error(`${label} is not a parseable X.509 certificate`);
    }
}

/**
 * Parse and strictly validate a Sigstore trusted_root.json-shaped object.
 * Requires certificateAuthorities[].certChain.certificates rawBytes that parse
 * to CA certificates with at least one self-signed root, plus non-empty tlogs[]
 * metadata with logId.keyId and a parseable publicKey.rawBytes. Optional
 * validFor windows on CAs and tlog public keys are enforced at verification
 * time. Optional registryKeys metadata pins npm registry signature keys.
 */
function parseTrustRoot(obj) {
    if (!isPlainObject(obj)) throw new Error('trust root is not a JSON object');
    const cas = Array.isArray(obj.certificateAuthorities) ? obj.certificateAuthorities : [];
    if (!cas.length) throw new Error('trust root has no certificateAuthorities array');
    const roots = [];
    const intermediates = [];
    const rootFingerprints = new Set();
    const certWindows = new Map();
    for (let i = 0; i < cas.length; i++) {
        const ca = cas[i];
        const chain = ca && isPlainObject(ca.certChain) && Array.isArray(ca.certChain.certificates)
            ? ca.certChain.certificates : [];
        if (!chain.length) throw new Error(`certificateAuthorities[${i}] has no certChain.certificates array`);
        const caWindow = isPlainObject(ca) ? _parseValidFor(ca.validFor, `certificateAuthorities[${i}]`) : null;
        for (let j = 0; j < chain.length; j++) {
            const entry = isPlainObject(chain[j]) ? chain[j] : {};
            const cert = _parseTrustRootCert(entry.rawBytes, `certificateAuthorities[${i}].certChain.certificates[${j}]`);
            if (!cert.ca) throw new Error(`certificateAuthorities[${i}].certChain.certificates[${j}] is not a CA certificate`);
            let selfIssued = false;
            try {
                selfIssued = cert.checkIssued(cert) && cert.verify(cert.publicKey);
            } catch (e) {
                selfIssued = false;
            }
            const fp = _certFingerprint(cert);
            if (selfIssued) {
                if (!rootFingerprints.has(fp)) {
                    roots.push(cert);
                    rootFingerprints.add(fp);
                }
            } else if (!intermediates.some((c) => _certFingerprint(c) === fp)) {
                intermediates.push(cert);
            }
            if (caWindow && !certWindows.has(fp)) certWindows.set(fp, caWindow);
        }
    }
    if (!roots.length) throw new Error('trust root has no self-signed CA root certificate');
    const rawTlogs = Array.isArray(obj.tlogs) ? obj.tlogs : [];
    if (!rawTlogs.length) throw new Error('trust root has no tlogs metadata array');
    const tlogs = [];
    for (let i = 0; i < rawTlogs.length; i++) {
        const t = rawTlogs[i];
        if (!isPlainObject(t) || !isPlainObject(t.logId) || typeof t.logId.keyId !== 'string' || !t.logId.keyId.trim()) {
            throw new Error(`tlogs[${i}] has no logId.keyId`);
        }
        const pubBytes = isPlainObject(t.publicKey) && typeof t.publicKey.rawBytes === 'string'
            ? decodeBase64Strict(t.publicKey.rawBytes) : null;
        if (!pubBytes) throw new Error(`tlogs[${i}] has no valid publicKey.rawBytes`);
        let keyObject;
        try {
            keyObject = crypto.createPublicKey({ key: pubBytes, format: 'der', type: 'spki' });
        } catch (e) {
            throw new Error(`tlogs[${i}].publicKey.rawBytes is not a parseable public key`);
        }
        const logId = t.logId.keyId.trim();
        const logIdBytes = decodeBase64Strict(logId);
        if (!logIdBytes || logIdBytes.length !== 32) {
            throw new Error(`tlogs[${i}].logId.keyId is not a base64 SHA-256 log ID`);
        }
        if (crypto.createHash('sha256').update(pubBytes).digest('base64') !== logId) {
            throw new Error(`tlogs[${i}].logId.keyId does not match sha256(publicKey.rawBytes)`);
        }
        const rawValid = isPlainObject(t.publicKey) && t.publicKey.validFor !== undefined ? t.publicKey.validFor : t.validFor;
        const tlogWindow = _parseValidFor(rawValid, `tlogs[${i}].publicKey`);
        const baseUrl = typeof t.baseUrl === 'string' ? t.baseUrl : '';
        tlogs.push({ logId, baseUrl, publicKey: pubBytes, keyObject, validFor: tlogWindow });
    }
    let registryKeys = new Map();
    if (Object.prototype.hasOwnProperty.call(obj, 'registryKeys')) {
        registryKeys = _parseRegistryKeyringValue(obj.registryKeys, 'trust root registryKeys');
    }
    return { roots, intermediates, rootFingerprints, tlogs, certWindows, registryKeys };
}

function loadTrustRoot(filePath, envName = DEPSTRUCT_TRUST_ROOT_ENV) {
    if (typeof filePath !== 'string' || !filePath.trim()) {
        throw new Error(`${envName} is set but empty`);
    }
    let text;
    try {
        text = fs.readFileSync(path.resolve(filePath), 'utf8');
    } catch (e) {
        throw new Error(`${envName} ${filePath} is not readable (${e.code || e.message})`);
    }
    let parsed;
    try {
        parsed = JSON.parse(text);
    } catch (e) {
        throw new Error(`${envName} ${filePath} is not readable JSON`);
    }
    return parseTrustRoot(parsed);
}

function _dedupeCerts(list) {
    const seen = new Set();
    const out = [];
    for (const cert of list) {
        const fp = _certFingerprint(cert);
        if (seen.has(fp)) continue;
        seen.add(fp);
        out.push(cert);
    }
    return out;
}

/**
 * Merge a current pinned trust root with a previous pinned root for staged
 * rollover. Both roots remain fully pinned; this is not a TUF update system.
 */
function mergeTrustRoots(primary, previous) {
    if (!primary) throw new Error('current trust root is missing');
    if (!previous) return primary;
    const rootFingerprints = new Set([...(primary.rootFingerprints || []), ...(previous.rootFingerprints || [])]);
    const certWindows = new Map(primary.certWindows || []);
    for (const [fp, window] of previous.certWindows || []) {
        if (!certWindows.has(fp)) certWindows.set(fp, window);
    }
    const registryKeys = _mergeRegistryKeys(primary.registryKeys || new Map(), previous.registryKeys || new Map());
    return {
        roots: _dedupeCerts([...(primary.roots || []), ...(previous.roots || [])]),
        intermediates: _dedupeCerts([...(primary.intermediates || []), ...(previous.intermediates || [])]),
        rootFingerprints,
        tlogs: [...(primary.tlogs || []), ...(previous.tlogs || [])],
        certWindows,
        registryKeys,
        rollover: true,
    };
}

/** Load the current trust root and an optional previous root for staged rollover. */
function loadTrustRoots(env = process.env) {
    const has = (key) => Object.prototype.hasOwnProperty.call(env, key);
    if (!has(DEPSTRUCT_TRUST_ROOT_ENV)) {
        if (has(DEPSTRUCT_TRUST_ROOT_PREVIOUS_ENV)) {
            throw new Error(`${DEPSTRUCT_TRUST_ROOT_PREVIOUS_ENV} is set but ${DEPSTRUCT_TRUST_ROOT_ENV} is not — a previous root alone is not a valid pin`);
        }
        return null;
    }
    const current = loadTrustRoot(env[DEPSTRUCT_TRUST_ROOT_ENV], DEPSTRUCT_TRUST_ROOT_ENV);
    if (!has(DEPSTRUCT_TRUST_ROOT_PREVIOUS_ENV)) return current;
    const previous = loadTrustRoot(env[DEPSTRUCT_TRUST_ROOT_PREVIOUS_ENV], DEPSTRUCT_TRUST_ROOT_PREVIOUS_ENV);
    return mergeTrustRoots(current, previous);
}

/** Verify a leaf chains through bundle/pinned intermediates to a pinned root. */
function verifyPinnedCertificateChain(leaf, bundleCerts, trustRoot, timeMs) {
    if (!trustRoot || !(trustRoot.rootFingerprints instanceof Set)) {
        return { ok: false, message: 'pinned trust root is missing' };
    }
    if (!_certValidAt(leaf, timeMs)) {
        return { ok: false, message: 'bundle leaf certificate is not valid at the transparency-log integratedTime' };
    }
    const candidates = [...bundleCerts, ...(trustRoot.intermediates || []), ...(trustRoot.roots || [])];
    const certWindow = (cert) => trustRoot.certWindows && trustRoot.certWindows.get(_certFingerprint(cert));
    const visited = new Set([_certFingerprint(leaf)]);
    let current = leaf;
    for (let depth = 0; depth < 16; depth++) {
        const fp = _certFingerprint(current);
        if (trustRoot.rootFingerprints.has(fp)) {
            if (!current.ca) return { ok: false, message: 'pinned root certificate is not a CA' };
            if (!_certValidAt(current, timeMs)) {
                return { ok: false, message: 'pinned root certificate is not valid at the transparency-log integratedTime' };
            }
            if (!_windowValidAt(certWindow(current), timeMs)) {
                return { ok: false, message: 'pinned root certificate is outside its pinned validFor window at transparency-log integratedTime' };
            }
            let selfIssued = false;
            try {
                selfIssued = current.checkIssued(current) && current.verify(current.publicKey);
            } catch (e) {
                selfIssued = false;
            }
            if (!selfIssued) return { ok: false, message: 'pinned root certificate is not self-signed' };
            return { ok: true };
        }
        const issuers = candidates.filter((c) => c !== current && _chainIssuedBy(current, c));
        if (!issuers.length) {
            let selfIssued = false;
            try {
                selfIssued = current.checkIssued(current) && current.verify(current.publicKey);
            } catch (e) {
                selfIssued = false;
            }
            if (selfIssued) {
                return { ok: false, message: `bundle certificate chain ends at untrusted self-signed root "${current.subject}"` };
            }
            return { ok: false, message: `bundle certificate chain is incomplete: no issuer for "${current.subject}"` };
        }
        const certValidIssuers = issuers.filter((c) => _certValidAt(c, timeMs));
        if (!certValidIssuers.length) {
            return { ok: false, message: `certificate chain issuer "${issuers[0].subject}" is not valid at transparency-log integratedTime` };
        }
        const validIssuers = certValidIssuers.filter((c) => _windowValidAt(certWindow(c), timeMs));
        if (!validIssuers.length) {
            return { ok: false, message: `certificate chain issuer "${certValidIssuers[0].subject}" is outside its pinned validFor window at transparency-log integratedTime` };
        }
        const next = validIssuers.find((c) => trustRoot.rootFingerprints.has(_certFingerprint(c))) || validIssuers[0];
        if (visited.has(_certFingerprint(next))) {
            return { ok: false, message: 'bundle certificate chain has a cycle' };
        }
        visited.add(_certFingerprint(next));
        current = next;
    }
    return { ok: false, message: 'bundle certificate chain is too deep' };
}

// ---- Rekor inclusion proof and signed checkpoint (known-gaps wave v7) ----
function _tlogInt(value) {
    let n;
    if (typeof value === 'number') n = value;
    else if (typeof value === 'string' && /^\d+$/.test(value)) n = Number(value);
    else return null;
    return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

function _leafHash(bytes) {
    return crypto.createHash('sha256').update(Buffer.from([0])).update(bytes).digest();
}

function _nodeHash(left, right) {
    return crypto.createHash('sha256').update(Buffer.from([1])).update(left).update(right).digest();
}

/** RFC 6962 inclusion proof: hash the leaf up the audit path to the tree root. */
function _inclusionRoot(leafHash, index, treeSize, hashes) {
    if (!Number.isSafeInteger(index) || !Number.isSafeInteger(treeSize) || treeSize <= 0 || index < 0 || index >= treeSize) {
        return { error: 'inclusion proof logIndex/treeSize are out of range' };
    }
    if (!Array.isArray(hashes) || hashes.length > 64) {
        return { error: 'inclusion proof hashes are missing or too long' };
    }
    let fn = index;
    let sn = treeSize - 1;
    let root = leafHash;
    for (const hash of hashes) {
        if (!Buffer.isBuffer(hash) || hash.length !== 32) {
            return { error: 'inclusion proof carries a malformed hash' };
        }
        if (sn === 0) return { error: 'inclusion proof has too many hashes' };
        if ((fn % 2) === 1 || fn === sn) {
            root = _nodeHash(hash, root);
            while ((fn % 2) === 0 && fn !== 0) {
                fn = Math.floor(fn / 2);
                sn = Math.floor(sn / 2);
            }
        } else {
            root = _nodeHash(root, hash);
        }
        fn = Math.floor(fn / 2);
        sn = Math.floor(sn / 2);
    }
    if (sn !== 0) return { error: 'inclusion proof has too few hashes' };
    return { root };
}

/** Parse a C2SP signed-note checkpoint: origin, tree size, root hash, signatures. */
function _parseCheckpointEnvelope(envelope) {
    if (typeof envelope !== 'string' || !envelope) return { error: 'inclusionProof.checkpoint.envelope is missing' };
    const sep = envelope.indexOf('\n\n');
    if (sep < 0) return { error: 'checkpoint envelope has no blank-line separator before signatures' };
    const note = envelope.slice(0, sep + 1);
    if (!note.endsWith('\n')) return { error: 'checkpoint note does not end with a newline' };
    const lines = note.slice(0, -1).split('\n');
    if (lines.length < 3) return { error: 'checkpoint note has fewer than origin/treeSize/rootHash lines' };
    const origin = lines[0].trim();
    if (!origin) return { error: 'checkpoint origin is empty' };
    if (!/^\d+$/.test(lines[1])) return { error: 'checkpoint tree size is not an integer' };
    const size = Number(lines[1]);
    if (!Number.isSafeInteger(size)) return { error: 'checkpoint tree size is out of range' };
    const rootHash = decodeBase64Strict(lines[2]);
    if (!rootHash || rootHash.length !== 32) return { error: 'checkpoint root hash is not a 32-byte base64 digest' };
    const sigs = [];
    const sigData = envelope.slice(sep + 2);
    for (const rawLine of sigData.split('\n')) {
        const line = rawLine.replace(/\r$/, '');
        if (!line) continue;
        const m = /^\u2014 (\S+) ([A-Za-z0-9+/=]+)$/.exec(line);
        if (!m) return { error: 'checkpoint signature line is malformed' };
        const bytes = decodeBase64Strict(m[2]);
        if (!bytes || bytes.length < 5) return { error: 'checkpoint signature carries no key hint and signature' };
        sigs.push({ name: m[1], hint: bytes.subarray(0, 4), signature: bytes.subarray(4) });
    }
    if (!sigs.length) return { error: 'checkpoint carries no signature' };
    return { noteBytes: Buffer.from(note, 'utf8'), origin, size, rootHash, signatures: sigs };
}

function _verifyCheckpointSignature(checkpoint, pinned, logIdBytes) {
    if (!pinned || !pinned.keyObject) return { ok: false, message: 'pinned tlog public key is unavailable' };
    const hint = logIdBytes.subarray(0, 4);
    let matchedHint = false;
    let matchedName = false;
    for (const sig of checkpoint.signatures) {
        if (!sig.hint.equals(hint)) continue;
        matchedHint = true;
        // Match the signature name literally against the pinned tlog base URL
        // (a signature line is attacker-controlled; never build a RegExp here).
        if (pinned.baseUrl && !pinned.baseUrl.includes(sig.name)) continue;
        matchedName = true;
        if (verifyDsseSignature(pinned.keyObject, checkpoint.noteBytes, sig.signature)) return { ok: true };
    }
    return {
        ok: false,
        message: !matchedHint
            ? 'checkpoint has no signature matching the pinned tlog logId key hint'
            : (!matchedName
                ? 'checkpoint signature name does not match the pinned tlog baseUrl'
                : 'checkpoint signature did not verify against the pinned tlog public key'),
    };
}

/** Verify one bundle tlog entry's inclusion proof and signed checkpoint. */
function verifyPinnedTlogEntry(entry, pinned, logIdBytes) {
    const problems = [];
    const push = (id, message) => problems.push({ id, message });
    if (!isPlainObject(entry)) {
        push('provenance:tlog-inclusion', 'transparency-log entry is not an object');
        return problems;
    }
    const proof = isPlainObject(entry.inclusionProof) ? entry.inclusionProof : null;
    if (!proof) {
        push('provenance:tlog-inclusion', 'transparency-log entry carries no inclusionProof');
        return problems;
    }
    const topIndex = _tlogInt(entry.logIndex);
    const proofIndex = _tlogInt(proof.logIndex);
    const treeSize = _tlogInt(proof.treeSize);
    if (topIndex === null) push('provenance:tlog-inclusion', 'transparency-log entry logIndex is missing or not an integer');
    if (proofIndex === null) push('provenance:tlog-inclusion', 'inclusionProof.logIndex is missing or not an integer');
    if (treeSize === null) push('provenance:tlog-inclusion', 'inclusionProof.treeSize is missing or not an integer');
    if (topIndex !== null && proofIndex !== null && topIndex !== proofIndex) {
        push('provenance:tlog-inclusion', `transparency-log entry logIndex ${topIndex} does not match inclusionProof.logIndex ${proofIndex}`);
    }
    const rootBytes = decodeBase64Strict(proof.rootHash);
    if (!rootBytes || rootBytes.length !== 32) {
        push('provenance:tlog-inclusion', 'inclusionProof.rootHash is not a 32-byte base64 digest');
    }
    let hashes = null;
    if (!Array.isArray(proof.hashes)) {
        push('provenance:tlog-inclusion', 'inclusionProof.hashes is not an array');
    } else {
        hashes = [];
        for (let i = 0; i < proof.hashes.length; i++) {
            const h = decodeBase64Strict(proof.hashes[i]);
            if (!h || h.length !== 32) {
                push('provenance:tlog-inclusion', `inclusionProof.hashes[${i}] is not a 32-byte base64 digest`);
                hashes = null;
                break;
            }
            hashes.push(h);
        }
    }
    const bodyBytes = decodeBase64Strict(entry.canonicalizedBody);
    if (!bodyBytes) {
        push('provenance:tlog-inclusion', 'transparency-log entry canonicalizedBody is missing or not valid base64');
    }
    if (bodyBytes && proofIndex !== null && treeSize !== null && hashes && rootBytes && rootBytes.length === 32) {
        const verdict = _inclusionRoot(_leafHash(bodyBytes), proofIndex, treeSize, hashes);
        if (verdict.error) {
            push('provenance:tlog-inclusion', verdict.error);
        } else if (!verdict.root.equals(rootBytes)) {
            push('provenance:tlog-inclusion', 'inclusion proof does not hash the canonicalizedBody to inclusionProof.rootHash');
        }
    }
    const checkpoint = isPlainObject(proof.checkpoint) ? _parseCheckpointEnvelope(proof.checkpoint.envelope) : { error: 'inclusionProof.checkpoint is missing' };
    if (checkpoint.error) {
        push('provenance:tlog-checkpoint', checkpoint.error);
        return problems;
    }
    if (treeSize !== null && checkpoint.size !== treeSize) {
        push('provenance:tlog-checkpoint', `checkpoint tree size ${checkpoint.size} does not match inclusionProof.treeSize ${treeSize}`);
    }
    if (rootBytes && rootBytes.length === 32 && !checkpoint.rootHash.equals(rootBytes)) {
        push('provenance:tlog-checkpoint', 'checkpoint root hash does not match inclusionProof.rootHash');
    }
    const sig = _verifyCheckpointSignature(checkpoint, pinned, logIdBytes);
    if (!sig.ok) push('provenance:tlog-checkpoint', sig.message);
    return problems;
}

/**
 * Grade one registry packument against the ledger row. Pure and exported for
 * the pins. It checks the presence and shape of the integrity digest, registry
 * signature and SLSA provenance attestation descriptor, plus a license match
 * when the row declares one. Passing options.registryKeys (Map keyid -> P-256
 * KeyObject) also verifies an ECDSA P-256 SHA-256 signature over
 * "name@version:integrity" from dist.signatures with a pinned keyid. Without
 * pinned keys the signature is shape-checked only and stays labeled unverified.
 * It does not fetch the attestation bundle; that half is gradeAttestationBundle().
 *
 * @returns {{id: string, message: string}[]} named problems (empty = pass)
 */
function gradeProvenance(name, row, packument, version, options = {}) {
    const problems = [];
    const p = isPlainObject(packument) ? packument : {};
    const versions = isPlainObject(p.versions) ? p.versions : {};
    const entry = Object.prototype.hasOwnProperty.call(versions, version) && isPlainObject(versions[version])
        ? versions[version] : null;
    if (!entry) {
        problems.push({ id: 'provenance:version', message: `"${name}@${version}" is not in the registry packument — provenance cannot be verified` });
        return problems;
    }
    const dist = isPlainObject(entry.dist) ? entry.dist : {};
    const integrity = parseIntegrity(dist.integrity);
    if (!integrity) {
        problems.push({ id: 'provenance:integrity', message: `"${name}@${version}" carries no readable dist.integrity — the tarball digest cannot be bound to the attestation` });
    } else if (integrity.alg !== 'sha512') {
        problems.push({ id: 'provenance:integrity', message: `"${name}@${version}" dist.integrity uses ${integrity.alg}; sha512 is required to bind the SLSA subject digest` });
    }
    const att = dist.attestations;
    if (!isPlainObject(att) || !Object.keys(att).length) {
        problems.push({ id: 'provenance:attestation', message: `"${name}@${version}" carries no dist.attestations — the registry recorded no provenance attestation for this version` });
    } else {
        const info = attestationEntryInfo(name, version, att);
        if (!info.ok) {
            problems.push({ id: 'provenance:attestation', message: `"${name}@${version}" ${info.message}` });
        }
    }
    const sigs = Array.isArray(dist.signatures) ? dist.signatures : [];
    const registryKeys = options && options.registryKeys instanceof Map && options.registryKeys.size > 0
        ? options.registryKeys : null;
    if (!sigs.length) {
        problems.push({ id: 'provenance:signature', message: `"${name}@${version}" carries no dist.signatures — the registry integrity signature is missing` });
    } else {
        const badIdx = sigs.findIndex((s) => !isPlainObject(s)
            || typeof s.keyid !== 'string' || !s.keyid.trim()
            || !decodeBase64Strict(s.sig));
        if (badIdx !== -1) {
            problems.push({ id: 'provenance:signature', message: `"${name}@${version}" dist.signatures[${badIdx}] has no keyid or no valid base64 sig — the registry integrity signature is malformed` });
        }
        if (registryKeys) {
            if (!integrity || integrity.alg !== 'sha512') {
                problems.push({ id: 'provenance:signature', message: `"${name}@${version}" cannot verify the pinned registry signature without a readable sha512 dist.integrity` });
            } else {
                const signed = Buffer.from(`${name}@${version}:${dist.integrity}`, 'utf8');
                let sawPinnedKey = false;
                let verified = false;
                for (const s of sigs) {
                    if (!isPlainObject(s) || typeof s.keyid !== 'string') continue;
                    const key = registryKeys.get(s.keyid.trim());
                    if (!key) continue;
                    sawPinnedKey = true;
                    const sigBytes = decodeBase64Strict(s.sig);
                    if (!sigBytes) continue;
                    if (_verifyRegistrySignature(key, signed, sigBytes)) {
                        verified = true;
                        break;
                    }
                }
                if (!verified) {
                    problems.push({
                        id: 'provenance:signature',
                        message: sawPinnedKey
                            ? `"${name}@${version}" dist.signatures did not verify against a pinned registry key over "${name}@${version}:${dist.integrity}"`
                            : `"${name}@${version}" dist.signatures names no keyid pinned in the registry keyring`,
                    });
                }
            }
        }
    }
    const declaredLic = row && row.license ? String(row.license).trim() : '';
    if (declaredLic) {
        let gotLic = entry.license || p.license;
        if (gotLic && typeof gotLic === 'object') gotLic = gotLic.type || gotLic.name;
        gotLic = String(gotLic || '').trim();
        if (!gotLic) {
            problems.push({ id: 'provenance:license', message: `"${name}@${version}" license is unreadable in the registry; the ledger declares "${declaredLic}"` });
        } else if (gotLic.toLowerCase() !== declaredLic.toLowerCase()) {
            problems.push({ id: 'provenance:license', message: `"${name}@${version}" registry license is "${gotLic}" but the ledger declares "${declaredLic}"` });
        }
    }
    return problems;
}

/** Parse VANT_DEPSTRUCT_PUBLISHER_IDENTITIES into a package -> identity array map. */
function parsePublisherIdentities(raw, envName = DEPSTRUCT_PUBLISHER_IDENTITIES_ENV) {
    if (typeof raw !== 'string') throw new Error(`${envName} must be a JSON object mapping package names to SAN identities`);
    if (!raw.trim()) throw new Error(`${envName} is set but empty`);
    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch (e) {
        throw new Error(`${envName} is not valid JSON`);
    }
    if (!isPlainObject(parsed)) throw new Error(`${envName} must be a JSON object mapping package names to SAN identities`);
    const keys = Object.keys(parsed);
    if (!keys.length) throw new Error(`${envName} must map at least one package`);
    const out = new Map();
    const normalizeIdentity = (value, label) => {
        if (typeof value !== 'string') throw new Error(`${label} must be a non-empty string`);
        const text = value.trim();
        // eslint-disable-next-line no-control-regex
        if (!text || text.length > 512 || /[\u0000-\u001f\u007f]/.test(text)) {
            throw new Error(`${label} must be a non-empty SAN identity up to 512 characters`);
        }
        const m = /^(URI|email):(.+)$/i.exec(text);
        const plain = m ? m[2].trim() : text;
        if (!plain) throw new Error(`${label} must name a non-empty URI or email SAN identity`);
        return plain;
    };
    for (const name of keys) {
        // eslint-disable-next-line no-control-regex
        if (typeof name !== 'string' || !name.trim() || name.length > 214 || /[\u0000-\u001f\u007f]/.test(name)) {
            throw new Error(`${envName} has an invalid package name`);
        }
        const value = parsed[name];
        const list = Array.isArray(value) ? value : [value];
        if (!list.length) throw new Error(`${envName} package ${JSON.stringify(name)} must name at least one publisher identity`);
        if (list.length > 16) throw new Error(`${envName} package ${JSON.stringify(name)} exceeds the 16-identity limit`);
        const identities = [];
        const seen = new Set();
        for (let i = 0; i < list.length; i++) {
            const id = normalizeIdentity(list[i], `${envName}[${JSON.stringify(name)}][${i}]`);
            if (!seen.has(id)) {
                seen.add(id);
                identities.push(id);
            }
        }
        out.set(name, identities);
    }
    return out;
}

/** Extract URI/email subjectAltName values from a parsed X.509 certificate. */
function _certificateSanIdentities(cert) {
    let text = '';
    try {
        text = cert && typeof cert.subjectAltName === 'string' ? cert.subjectAltName : '';
    } catch (e) {
        text = '';
    }
    if (!text.trim()) return [];
    const parts = text.split(/,\s*(?=(?:URI|email|DNS|IP Address|DirName|othername|Registered ID):)/i);
    const out = [];
    for (const part of parts) {
        const m = /^(URI|email):(.+)$/i.exec(part.trim());
        if (!m) continue;
        const value = m[2].trim();
        if (value) out.push(value);
    }
    return out;
}

/**
 * Grade the fetched npm attestation bundle body for one package@version. Pure
 * and exported for the pins. It requires a SLSA provenance entry whose DSSE
 * payload is an in-toto statement binding this package@version and the
 * dist.integrity sha512 digest, verifies the DSSE signature against the bundle
 * signing certificate public key, and checks the certificate issuer names
 * Sigstore and covers the transparency-log integratedTime. Passing
 * `options.trustRoot` (from loadTrustRoots/parseTrustRoot) also requires the leaf
 * to chain to an exact pinned Fulcio root at the transparency-log time, each
 * tlog entry to name a pinned log ID, and each pinned tlog entry's Rekor
 * inclusion proof and signed checkpoint to verify against that pinned tlog's
 * public key. Multiple roots/tlog keys and their validFor windows are enforced;
 * a staged previous root can be merged by loadTrustRoots(). Passing
 * `options.publisherIdentities` (an array of pinned SAN URI/email identities)
 * requires the bundle signing certificate subjectAltName to match one of them.
 * TUF metadata verification is a separate lane (verifyTufPins).
 *
 * @returns {{id: string, message: string}[]} named problems (empty = pass)
 */
function gradeAttestationBundle(name, version, integrityValue, body, expectedPredicateType = '', options = {}) {
    const trustRoot = options && options.trustRoot ? options.trustRoot : null;
    const publisherIdentities = options && Array.isArray(options.publisherIdentities) ? options.publisherIdentities : null;
    const parsed = parseIntegrity(integrityValue);
    if (!parsed || parsed.alg !== 'sha512') {
        return [{ id: 'provenance:integrity', message: `"${name}@${version}" has no sha512 dist.integrity to bind the attestation subject` }];
    }
    const resp = isPlainObject(body) ? body : {};
    const atts = Array.isArray(resp.attestations) ? resp.attestations : [];
    if (!atts.length) {
        return [{ id: 'provenance:bundle', message: `"${name}@${version}" attestation endpoint returned no attestations array` }];
    }
    const slsa = atts.filter((a) => isPlainObject(a) && SLSA_PREDICATE_RE.test(String(a.predicateType || '')));
    if (!slsa.length) {
        return [{ id: 'provenance:bundle', message: `"${name}@${version}" attestation endpoint carries no SLSA provenance entry` }];
    }
    const failures = [];
    let verified = 0;
    for (const entry of slsa) {
        const entryProblems = [];
        const push = (id, message) => entryProblems.push({ id, message });
        if (expectedPredicateType && entry.predicateType !== expectedPredicateType) {
            push('provenance:bundle', `SLSA predicateType "${entry.predicateType}" does not match the packument's "${expectedPredicateType}"`);
        }
        const bundle = isPlainObject(entry.bundle) ? entry.bundle : null;
        const envelope = bundle && isPlainObject(bundle.dsseEnvelope) ? bundle.dsseEnvelope : null;
        if (!envelope) {
            failures.push({ id: 'provenance:bundle', message: `"${name}@${version}" SLSA provenance entry has no dsseEnvelope` });
            continue;
        }
        const payloadType = envelope.payloadType;
        if (payloadType !== DSSE_PAYLOAD_TYPE) {
            push('provenance:bundle', `DSSE payloadType is "${payloadType || 'missing'}", expected "${DSSE_PAYLOAD_TYPE}"`);
        }
        const payloadBytes = decodeBase64Strict(envelope.payload);
        if (!payloadBytes) {
            push('provenance:bundle', 'DSSE payload is missing or not valid base64');
        } else {
            let statement = null;
            try {
                statement = JSON.parse(payloadBytes.toString('utf8'));
            } catch (e) {
                push('provenance:bundle', 'DSSE payload does not decode to JSON');
            }
            if (statement !== null) {
                if (!isPlainObject(statement)) {
                    push('provenance:bundle', 'DSSE payload is not an in-toto JSON object');
                } else {
                    if (typeof statement._type !== 'string' || !statement._type.startsWith('https://in-toto.io/Statement/')) {
                        push('provenance:bundle', `statement _type "${statement._type || 'missing'}" is not an in-toto Statement`);
                    }
                    if (statement.predicateType !== entry.predicateType) {
                        push('provenance:bundle', `statement predicateType "${statement.predicateType || 'missing'}" does not match "${entry.predicateType}"`);
                    }
                    const subjects = Array.isArray(statement.subject) ? statement.subject : [];
                    const match = subjects.find((s) => isPlainObject(s)
                        && subjectNameMatches(s.name, name, version)
                        && isPlainObject(s.digest)
                        && typeof s.digest.sha512 === 'string'
                        && s.digest.sha512.toLowerCase() === parsed.hex);
                    if (!subjects.length) {
                        push('provenance:subject', 'statement carries no subject');
                    } else if (!match) {
                        push('provenance:subject', `statement subject does not bind "${name}@${version}" to tarball sha512 ${parsed.hex}`);
                    }
                }
            }
        }
        const sigList = Array.isArray(envelope.signatures) ? envelope.signatures : [];
        const decodedSigs = sigList
            .filter(isPlainObject)
            .map((s) => decodeBase64Strict(s.sig))
            .filter(Boolean);
        if (!decodedSigs.length) {
            push('provenance:bundle-signature', 'DSSE envelope carries no valid base64 signature');
        } else if (payloadBytes && payloadType === DSSE_PAYLOAD_TYPE) {
            const vm = isPlainObject(bundle.verificationMaterial) ? bundle.verificationMaterial : null;
            let certEntries = [];
            if (vm && isPlainObject(vm.x509CertificateChain) && Array.isArray(vm.x509CertificateChain.certificates)
                && vm.x509CertificateChain.certificates.length) {
                certEntries = vm.x509CertificateChain.certificates;
            } else if (vm && isPlainObject(vm.certificate) && typeof vm.certificate.rawBytes === 'string' && vm.certificate.rawBytes) {
                certEntries = [vm.certificate];
            }
            if (!certEntries.length) {
                push('provenance:bundle-signature', 'SLSA bundle carries no signing certificate to verify the DSSE signature');
            } else {
                const certs = [];
                let certParseError = '';
                for (let i = 0; i < certEntries.length; i++) {
                    const raw = isPlainObject(certEntries[i]) ? certEntries[i].rawBytes : '';
                    const certBytes = decodeBase64Strict(raw);
                    if (!certBytes) {
                        certParseError = `bundle certificate[${i}] is not valid base64 DER`;
                        break;
                    }
                    try {
                        certs.push(new crypto.X509Certificate(certBytes));
                    } catch (e) {
                        certParseError = `bundle certificate[${i}] is not a parseable X.509 certificate`;
                        break;
                    }
                }
                if (certParseError) {
                    push('provenance:bundle-certificate', certParseError);
                } else if (!certs.length) {
                    push('provenance:bundle-signature', 'SLSA bundle carries no signing certificate to verify the DSSE signature');
                } else {
                    const cert = certs[0];
                    const chainExtras = certs.slice(1);
                    const issuer = String(cert.issuer || '').replace(/\s+/g, ' ').trim();
                    if (!/sigstore/i.test(issuer)) {
                        push('provenance:bundle-certificate', `bundle certificate issuer "${issuer || 'empty'}" is not Sigstore`);
                    }
                    if (publisherIdentities) {
                        const sanValues = _certificateSanIdentities(cert);
                        const matched = publisherIdentities.length > 0
                            && sanValues.some((value) => publisherIdentities.includes(value));
                        if (!matched) {
                            push('provenance:publisher', `bundle certificate subjectAltName does not match a pinned publisher identity for "${name}"`);
                        }
                    }
                    const tlogs = vm && Array.isArray(vm.tlogEntries) ? vm.tlogEntries : [];
                    const times = tlogs
                        .filter(isPlainObject)
                        .map((t) => Number(t.integratedTime))
                        .filter((n) => Number.isFinite(n) && n > 0);
                    if (!tlogs.length) {
                        push('provenance:bundle-certificate', 'SLSA bundle carries no transparency-log entry');
                    } else if (!times.length) {
                        push('provenance:bundle-certificate', 'transparency-log entry carries no integratedTime');
                    } else {
                        if (times.some((sec) => !_certValidAt(cert, sec * 1000))) {
                            push('provenance:bundle-certificate', 'bundle certificate validity window does not cover the transparency-log integratedTime');
                        }
                        if (trustRoot) {
                            const pinnedByLogId = new Map();
                            for (const p of trustRoot.tlogs || []) {
                                if (!p || typeof p.logId !== 'string') continue;
                                if (!pinnedByLogId.has(p.logId)) pinnedByLogId.set(p.logId, []);
                                pinnedByLogId.get(p.logId).push(p);
                            }
                            let logIdsOk = true;
                            for (const t of tlogs) {
                                if (!isPlainObject(t)) { logIdsOk = false; continue; }
                                const keyId = isPlainObject(t.logId) && typeof t.logId.keyId === 'string' ? t.logId.keyId.trim() : '';
                                const pinnedList = pinnedByLogId.get(keyId);
                                if (!pinnedList || !pinnedList.length) { logIdsOk = false; continue; }
                                const logIdBytes = decodeBase64Strict(keyId);
                                if (!logIdBytes || logIdBytes.length !== 32) { logIdsOk = false; continue; }
                                const sec = Number(t.integratedTime);
                                const timeMs = Number.isFinite(sec) && sec > 0 ? sec * 1000 : NaN;
                                let accepted = false;
                                let chosenProblems = [];
                                for (const pinned of pinnedList) {
                                    const entryProblems = [];
                                    if (!_windowValidAt(pinned.validFor, timeMs)) {
                                        entryProblems.push({
                                            id: 'provenance:tlog-validity',
                                            message: `pinned tlog key ${keyId} is outside its pinned validFor window at integratedTime ${String(t.integratedTime)}`,
                                        });
                                    }
                                    for (const p of verifyPinnedTlogEntry(t, pinned, logIdBytes)) entryProblems.push(p);
                                    if (entryProblems.length === 0) { accepted = true; break; }
                                    if (!chosenProblems.length) chosenProblems = entryProblems;
                                }
                                if (!accepted) {
                                    for (const p of chosenProblems) push(p.id, p.message);
                                }
                            }
                            if (!logIdsOk) {
                                push('provenance:bundle-certificate', 'transparency-log entry logId.keyId does not match a pinned trusted-root tlog');
                            }
                            for (const sec of times) {
                                const chainVerdict = verifyPinnedCertificateChain(cert, chainExtras, trustRoot, sec * 1000);
                                if (!chainVerdict.ok) {
                                    push('provenance:bundle-certificate', chainVerdict.message);
                                    break;
                                }
                            }
                        }
                    }
                    const pae = dssePae(payloadType, payloadBytes);
                    if (!decodedSigs.some((sig) => verifyDsseSignature(cert.publicKey, pae, sig))) {
                        push('provenance:bundle-signature', 'DSSE signature does not verify with the bundle certificate public key');
                    }
                }
            }
        }
        if (entryProblems.length === 0) verified += 1;
        else failures.push(...entryProblems);
    }
    if (verified > 0) return [];
    const seen = new Set();
    const unique = [];
    for (const f of failures) {
        const key = f.id + '\0' + f.message;
        if (seen.has(key)) continue;
        seen.add(key);
        unique.push(f);
    }
    return unique.length ? unique : [{ id: 'provenance:bundle', message: `"${name}@${version}" no SLSA attestation entry verified` }];
}

// A lane's size budget, in bytes. A dep that ships in the artifact gets the
// tightest leash; a CI-only tool may be larger because it never ships.
const SIZE_BUDGET_BYTES = Object.freeze({
    code: 1024 * 1024,        // 1 MiB: ships in the pod
    ci: 4 * 1024 * 1024,      // 4 MiB: build/gate tool, never in the artifact
    config: 1024 * 1024,      // 1 MiB: root toolchain config
    peer: 512 * 1024,         // 512 KiB: peer support only
    record: 512 * 1024,       // 512 KiB: a ledger record, no runtime lane
});

/** Parse `size`: a byte number, or a human string like "180 KB" / "2 MB". */
function parseSize(value) {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return Math.round(value);
    const m = /^\s*(\d+(?:\.\d+)?)\s*(b|kb|kib|mb|mib|gb|gib)?\s*$/i.exec(String(value == null ? '' : value));
    if (!m) return null;
    const unit = (m[2] || 'b').toLowerCase();
    const mult = unit === 'b' ? 1
        : (unit === 'kb' || unit === 'kib') ? 1024
        : (unit === 'mb' || unit === 'mib') ? 1024 * 1024
        : 1024 * 1024 * 1024;
    return Math.round(Number(m[1]) * mult);
}

function fmtBytes(n) {
    if (n >= 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + ' MB';
    if (n >= 1024) return (n / 1024).toFixed(1) + ' KB';
    return n + ' B';
}

/**
 * Grade one candidate dependency. Pure: no I/O, no globals mutated.
 * A missing row, a missing template field, an unknown lane or an oversize
 * `size` is a named problem. An empty row is never a pass.
 */
function checkNewDep(name, row, opts = {}) {
    const problems = [];
    const declared = opts.declared ? ` (declared ${opts.declared})` : '';
    if (!row) {
        return {
            ok: false,
            problems: [`"${name}"${declared} is a new dependency with no ledger row — add one with lane, license, why, size, alternatives`],
        };
    }
    const missing = NEW_DEP_FIELDS.filter((field) => {
        const v = row[field];
        return v == null || (typeof v === 'string' && !v.trim());
    });
    if (missing.length) {
        problems.push(`"${name}"${declared} ledger row is missing ${missing.join(', ')} — every new dependency names lane, license, why, size, alternatives`);
    }
    if (row.lane && !(row.lane in SIZE_BUDGET_BYTES)) {
        problems.push(`"${name}" names lane "${row.lane}" — a lane must be one of ${Object.keys(SIZE_BUDGET_BYTES).join(', ')}`);
    }
    if (row.size != null && String(row.size).trim()) {
        const bytes = parseSize(row.size);
        if (bytes === null) {
            problems.push(`"${name}" size "${row.size}" is not a byte count or a KB/MB value`);
        } else {
            const budget = SIZE_BUDGET_BYTES[row.lane];
            if (budget != null && bytes > budget) {
                problems.push(`"${name}" is ${fmtBytes(bytes)} but the "${row.lane}" lane budget is ${fmtBytes(budget)} — a 2 MB dep for a small helper must justify itself, not ship`);
            }
        }
    }
    return { ok: problems.length === 0, problems };
}

// The family pins the compliance map records: the tree rides the CURRENT cut,
// so the declared line and the pin must agree on major AND minor (a patch may
// differ — the caret legitimately resolves newer patches).
const FAMILY_PINS = {
    'crashtest': '1.4.0',
    'eyestruct': '1.5.0',
    'packstruct': '1.2.0',
    'poststruct': '1.7.0',
    'govstruct': '1.2.0',
    'monoforge': '1.2.1',
};

// An intentional hold: an engine that must stay behind the current cut. A hold
// is declared, dated and explained — it is not the silence of an unenforced
// check. Read by the pin law and reported as an info row.
const FAMILY_HOLDS = {
    // 'eyestruct': { at: '1.3', why: 'the 1.4 cut renames a flag the nightly lane passes', until: '0.9.0' },
};

// The family-adjacent census (NOT declared deps — appended to the human
// table and guarded where honesty demands a guard).
const ADJACENT = [
    {
        name: 'gistory-sync',
        guard: 'must-stay-declared-absent',
        why: 'pre-npm (the tag-driven registry ladder; built 0.9.0 in dhaupin/gistory): a declared dep here 404s npm ci for every consumer — the same adoption law that ran the S0→S1 library lane',
    },
    {
        name: 'prestruct',
        guard: 'lives-in-web-home',
        why: "the home flavor's own build tool (web/home/package.json) — the one-way boundary keeps it out of the root ledger", 
    },
];

// ---- findings + emit plumbing (poststruct-style verdicts) ----
const findings = [];
function row(id, page, level, message) {
    findings.push({ id, page, level, message });
}
const fail = (id, page, message) => row(id, page, 'fail', message);
const warn = (id, page, message) => row(id, page, 'warn', message);

function esc(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
// Word-boundary law, scoped-name edition: a plain \b never fires before '@'
// (it is a non-word char, so "@typescript-eslint/parser" can never sit at a
// \b boundary). The boundary here is the character CLASS instead: either
// line start or a char that is neither alnum nor the scoped-name '@', and a
// trailing lookahead banning an alnum run-on (npm names carry no digits at
// their tail token seams where evidence matters).
function nameRe(name) {
    return new RegExp('(^|[^A-Za-z0-9@])' + esc(name) + '(?![A-Za-z0-9])');
}

// ---- evidence scanner (files on disk only; no sockets) ----
function read(rel) {
    try { return fs.readFileSync(path.join(ROOT, rel), 'utf8'); } catch { return null; }
}

function collectFiles(dir, exts) {
    const out = [];
    if (!fs.existsSync(path.join(ROOT, dir))) return out;
    for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
        const rel = path.join(dir, entry.name);
        const full = path.join(ROOT, rel);
        if (entry.isDirectory()) {
            if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.prestruct' || entry.name.startsWith('.')) continue;
            out.push(...collectFiles(rel, exts));
        } else if (exts.some((e) => entry.name.endsWith(e))) {
            out.push(rel);
        }
    }
    return out;
}

const CODE_FILES = [
    ...collectFiles('lib', ['.js']),
    ...collectFiles('bin', ['.js']),
    ...collectFiles('scripts', ['.js', '.cjs']),
    ...collectFiles('test', ['.js']),
    ...collectFiles('govstruct', ['.json']),
];
const WORKFLOW_FILES = collectFiles(path.join('.github', 'workflows'), ['.yml']);
const README_RELPATH = 'packs/README.md';
const CI_JSON = path.join('.github', 'workflows', 'test.yml');

function evidenceFor(name) {
    const re = nameRe(name);
    const sites = { code: [], cli: [], config: [], ledger: [] };
    for (const rel of CODE_FILES) {
        if (rel === 'govstruct' + path.sep + 'registry.json' || rel === 'govstruct' + path.sep + 'apps.json') continue;
        const src = read(rel);
        if (!src) continue;
        const mod = rel.startsWith('lib') || rel.startsWith('bin') || rel.startsWith('test');
        src.split('\n').forEach((line, i) => {
            if (!re.test(line)) return;
            if (mod && /require\(|import /.test(line)) sites.code.push(`${rel}:${i + 1}`);
            else if (/npx |spawn|npm run/.test(line) || rel.startsWith('scripts')) sites.cli.push(`${rel}:${i + 1}`);
        });
    }
    // package.json scripts — the cli surface (declarations are covered by the
    // ledger-coverage check; the scripts section is where the dep RUNS)
    const pkg = JSON.parse(read('package.json'));
    for (const [key, cmd] of Object.entries(pkg.scripts || {})) {
        if (re.test(String(cmd))) sites.cli.push(`package.json:scripts.${key}`);
    }
    for (const rel of WORKFLOW_FILES) {
        const src = read(rel);
        if (src) src.split('\n').forEach((line, i) => {
            if (re.test(line) && rel === CI_JSON) sites.cli.push(`${rel}:${i + 1}`);
        });
    }
    // root config
    for (const rel of ['eslint.config.mjs', 'poststruct.config.js', 'govstruct.config.json']) {
        const src = read(rel);
        if (src && re.test(src)) sites.config.push(rel);
    }
    // ledger surfaces
    for (const rel of [README_RELPATH, 'govstruct/compliance/vant.json']) {
        const src = read(rel);
        if (src && re.test(src)) sites.ledger.push(rel);
    }
    return sites;
}

// ---- pin mathematics (caret care, no semver dep) ----
function caretComponents(range) {
    const m = /^\^(\d+)\.(\d+)\.(\d+)$/.exec(String(range).trim());
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}
function resolvedComponents(version) {
    const m = /^(\d+)\.(\d+)\.(\d+)/.exec(String(version));
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

// The family cut: major and minor must agree; a patch difference is fine.
function sameCut(got, want) {
    return got[0] === want[0] && got[1] === want[1];
}

// A declared hold covers the cut it names ('1.3', '1.3.x' or '^1.3.0').
function holdFor(name, got) {
    const hold = FAMILY_HOLDS[name];
    if (!hold || !hold.at) return null;
    const m = /^(\d+)(?:\.(\d+))?/.exec(String(hold.at).replace(/^[\^~=]+/, ''));
    if (!m) return null;
    if (Number(m[1]) !== got[0]) return null;
    if (m[2] != null && Number(m[2]) !== got[1]) return null;
    return hold;
}

// The one verdict shape the three pin checks share.
function gradeCut(id, page, name, got, want, pin, label) {
    if (sameCut(got, want)) return true;
    const hold = holdFor(name, got);
    if (hold) {
        row('pin:family-hold', page, 'info', `"${name}" is held at ${got[0]}.${got[1]}.x (${label}) while the family cut is ${pin} — held until ${hold.until || 'further notice'}: ${hold.why || 'no reason recorded'}`);
        return true;
    }
    fail(id, page, `"${name}" is pinned ${got[0]}.${got[1]}.x (${label}) but the family cut is ${pin} — the tree rides the current cut (a patch may differ; bump the pin, or declare a FAMILY_HOLDS row)`);
    return false;
}

// ---- the census ----
function census(opts = {}) {
    const pkg = JSON.parse(read('package.json'));
    const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
    const declared = Object.keys(deps);
    const ledgerNames = Object.keys(LEDGER);

    // 1. ledger coverage — both directions, the never-add law.
    for (const name of declared) {
        if (!LEDGER[name]) {
            fail('ledger:coverage', 'package.json',
                `"${name}" is declared but absent from the dependency ledger (scripts/audit-deps.js LEDGER) — the never-add-deps law: a dependency ride requires a conscious row with lane + honest note`);
        }
    }
    for (const name of ledgerNames) {
        if (!(name in deps)) {
            fail('ledger:coverage', 'scripts/audit-deps.js',
                `the ledger carries "${name}" but package.json does not declare it — retire the ledger row in the same change that drops the dep`);
        }
    }

    // 1b. admission — a dep added after the frozen baseline must prove
    // itself before it lands (vant#541). The 17 baseline rows are skipped.
    if (requireNew) {
        for (const name of declared) {
            if (LEDGER_BASELINE.has(name)) continue;
            const verdict = checkNewDep(name, LEDGER[name], { declared: deps[name] });
            for (const problem of verdict.problems) fail('admission:new-dep', 'package.json', problem);
        }
    }

    // 1c. review clock — a dep outside the frozen baseline must carry review
    // metadata in its ledger row and must not be overdue against now.
    for (const name of declared) {
        if (LEDGER_BASELINE.has(name)) continue;
        if (!LEDGER[name]) continue; // ledger:coverage already failed
        const review = checkDepReview(name, LEDGER[name], { nowMs: opts.nowMs });
        for (const problem of review.problems) fail('review:clock', 'package.json', problem);
    }

    // 2. pin law — family caret lines ride FAMILY_PINS' majors, and the
    // compliance map's "pin" fields must agree with what is declared.
    const complianceSrc = read('govstruct/compliance/vant.json');
    const compliancePins = {};
    if (complianceSrc) {
        const re = /"pin"\s*:\s*"([a-z0-9-]+)@(\d+)\.(\d+)\.(\d+)"/g;
        let m;
        while ((m = re.exec(complianceSrc)) !== null) {
            compliancePins[m[1]] = [Number(m[2]), Number(m[3]), Number(m[4])];
        }
    }
    for (const [name, pin] of Object.entries(FAMILY_PINS)) {
        const declaredRange = deps[name];
        if (declaredRange == null) continue;
        const got = caretComponents(declaredRange);
        if (!got) {
            warn('pin:caret', 'package.json', `"${name}" rides "${declaredRange}" — the family rides ^major.minor.patch carets (the wave-19.27 pin line)`);
            continue;
        }
        const want = resolvedComponents(pin);
        gradeCut('pin:family-minor', 'package.json', name, got, want, pin, declaredRange);
        const cGot = compliancePins[name];
        if (cGot && !sameCut(cGot, got)) {
            gradeCut('pin:map-minor', 'govstruct/compliance/vant.json', name, cGot, got, `${got.join('.')} (package.json declares ${declaredRange})`, `${name}@${cGot.join('.')} in the compliance map`);
        }
    }

    // 3. use-check — every dep shows evidence authorized by its lane.
    for (const name of declared) {
        const entry = LEDGER[name];
        if (!entry) continue;
        const sites = evidenceFor(name);
        const total = sites.code.length + sites.cli.length + sites.config.length + sites.ledger.length;
        if (total === 0) {
            fail('use:evidence', 'package.json', `"${name}" claims lane "${entry.lane}" but the census finds zero evidence in lib/ bin/ scripts/ tests/ workflows/ config/ ledgers/ — an unwired dependency is a finding`);
            continue;
        }
        const laneWaits = {
            code: ['code', 'cli', 'config'],
            ci: ['cli'],
            config: ['config', 'cli', 'code'],
            peer: ['config', 'cli', 'code', 'ledger'],
            record: ['ledger'],
        };
        const admitted = laneWaits[entry.lane] || [];
        const authorized = admitted.some((k) => sites[k].length > 0);
        if (!authorized) {
            warn('use:lane', 'package.json',
                `"${name}" claims lane "${entry.lane}" whose authorized classes (${admitted.join(', ')}) are empty — its evidence rides ${Object.entries(sites).filter(([, v]) => v.length).map(([k, v]) => `${k}(${v.length})`).join(' + ')}`);
        }
    }

    // 4. lockfile parity — every declared dep resolves in package-lock.json.
    const lock = JSON.parse(read('package-lock.json'));
    for (const name of declared) {
        const entry = (lock.packages || {})[`node_modules/${name}`];
        if (!entry || !entry.version) {
            fail('lock:parity', 'package-lock.json', `"${name}" does not resolve in package-lock.json — npm ci reproducibility is broken for this manifest`);
        }
    }
    // family resolved cuts ride the recorded pins too (installed != declared is fine; a cut drift is not)
    for (const [name, pin] of Object.entries(FAMILY_PINS)) {
        const resolved = ((lock.packages || {})[`node_modules/${name}`] || {}).version;
        const got = resolvedComponents(resolved || '');
        if (got) {
            const want = resolvedComponents(pin);
            gradeCut('lock:family-minor', 'package-lock.json', name, got, want, pin, `the lock resolves ${resolved}`);
        }
    }

    // 5. adjacent guards — the family's wider truth, guarded honestly.
    if ('gistory-sync' in deps || (pkg.dependencies || {})['gistory-sync']) {
        fail('adjacent:pre-npm', 'package.json', 'gistory-sync is pre-npm (registry-ladder law): declaring it breaks `npm ci` on a 404 — adopt only when its first tag lands (packs/README.md)');
    }
    const homePkg = read(path.join('web', 'home', 'package.json'));
    if (homePkg && !nameRe('prestruct').test(homePkg)) {
        warn('adjacent:web-home', path.join('web', 'home', 'package.json'), 'the home flavor no longer carries its own prestruct row while poststruct audits its dist — an honest drift to glance at');
    }

    // 6. compliance resolves — the govstruct hook: every lane the
    // evidence map names must exist in the tree it describes.
    const scripts = pkg.scripts || {};
    try {
        const compliance = JSON.parse(complianceSrc);
        for (const gate of compliance.gates || []) {
            for (const runCmd of gate.runs || []) {
                const cmd = String(runCmd).trim();
                if (cmd.startsWith('npm run ')) {
                    const sub = cmd.slice('npm run '.length).split(/\s+/)[0];
                    if (!scripts[sub]) {
                        fail('compliance:resolves', 'govstruct/compliance/vant.json', `the compliance map runs "${runCmd}" but "lint:${sub}" is not a script in package.json — the evidence map named a lane that does not exist`);
                    }
                } else if (cmd.startsWith('npx ')) {
                    const dep = cmd.slice('npx '.length).split(/\s+/)[0].split('@')[0].split('/')[0];
                    const scoped = cmd.slice('npx '.length).split(/\s+/)[0];
                    const okScoped = /^\s*@[a-z0-9-]+\/[a-z0-9-]+/.test(scoped);
                    const nameResolved = okScoped ? scoped.split('@')[0] + '/' + scoped.split('/')[1] : null;
                    void nameResolved;
                    if (dep && !(dep in scripts) && !(dep in LEDGER) && !(ADJACENT.some((a) => a.name === dep))) {
                        fail('compliance:resolves', 'govstruct/compliance/vant.json', `the compliance map runs "${runCmd}" but "${dep}" is neither a script, a ledger dep, nor an adjacent record — the map names a tool the tree does not carry`);
                    }
                } else if (cmd.startsWith('node ')) {
                    const file = cmd.slice('node '.length).split(/\s+/)[0];
                    if (!fs.existsSync(path.join(ROOT, file))) {
                        fail('compliance:resolves', 'govstruct/compliance/vant.json', `the compliance map runs "${runCmd}" but ${file} does not exist — the map names a lane the tree does not carry`);
                    }
                }
            }
        }
    } catch (e) {
        fail('compliance:resolves', 'govstruct/compliance/vant.json', `the compliance map is unreadable JSON (${String(e).slice(0, 120)}) — govstruct check should have caught this; the census refuses to grade`);
    }

    return { pkg, deps, declared, ledgerNames };
}

// ---- the probe (the pickup handler: one dep, the same verdict math) ----
// The census grades the whole fleet; the probe grades a single name with
// the per-dep subset of that machinery, so a lane can ask "is crashtest
// still wired?" without sweeping the whole tree. Typed refusals carry the
// load: an unknown name, an unledgered declare, a failed verdict — every
// outcome is a named row, and exit 1 iff the probe graded a FAIL.
function probe(name) {
    const pkg = JSON.parse(read('package.json'));
    const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
    const adjacent = ADJACENT.find((a) => a.name === name);

    console.log(`\n🔍 DEP PROBE (depstruct): ${name}\n`);
    if (adjacent) {
        // an adjacent name is graded by its guard, not the ledger doors
        const declared = Object.prototype.hasOwnProperty.call(deps, name);
        const wanted = adjacent.guard === 'must-stay-declared-absent';
        const holds = wanted ? !declared : declared;
        console.log(`  [adjacent] ${name}: guard "${adjacent.guard}" ${holds ? 'HOLDS' : 'BROKEN'}`);
        if (wanted && declared) {
            fail('adjacent:pre-npm', 'package.json', `${name} is pre-npm: a declared dep here 404s npm ci for every consumer`
            );
        }
        if (!wanted && !declared) {
            warn('adjacent:web-home', 'web/home/package.json', `${name} no longer rides where its guard places it — an honest drift to glance at`);
        }
        console.log(`  why: ${adjacent.why}`);
        console.log('');
        probeExit();
        return;
    }
    if (!deps[name]) {
        fail('probe:unknown', 'package.json', `"${name}" is neither declared in package.json nor an adjacent record — the crew has no such name to probe (the ledger carries: ${Object.keys(LEDGER).join(', ')})`);
        console.log(`  ✗ ${name} is not a declared dep — typed refusal, nothing graded (ledger names: ${Object.keys(LEDGER).join(', ')})`);
        console.log('');
        probeExit();
        return;
    }
    const row0 = LEDGER[name];
    if (!row0) {
        fail('ledger:coverage', 'package.json', `"${name}" is declared but absent from the dependency ledger — the never-add-deps law`);
        console.log(`  ✗ ${name} is declared but has no ledger row — the never-add law refuses it`);
        console.log('');
        probeExit();
        return;
    }

    // pin law (per-name)
    const pin = FAMILY_PINS[name];
    if (pin) {
        const declaredRange = deps[name];
        const got = caretComponents(declaredRange);
        if (got) {
            const want = resolvedComponents(pin);
            gradeCut('pin:family-minor', 'package.json', name, got, want, pin, declaredRange);
        } else {
            warn('pin:caret', 'package.json', `"${name}" rides "${declaredRange}" — the family rides ^major.minor.patch carets`);
        }
    }

    // use-check (per-name)
    const sites = evidenceFor(name);
    const total = sites.code.length + sites.cli.length + sites.config.length + sites.ledger.length;
    const laneWaits = {
        code: ['code', 'cli', 'config'],
        ci: ['cli'],
        config: ['config', 'cli', 'code'],
        peer: ['config', 'cli', 'code', 'ledger'],
        record: ['ledger'],
    };
    const admitted = laneWaits[row0.lane] || [];
    if (total === 0) {
        fail('use:evidence', 'package.json', `"${name}" claims lane "${row0.lane}" but the census finds zero evidence — an unwired dependency is a finding`);
    } else if (!admitted.some((k) => sites[k].length > 0)) {
        warn('use:lane', 'package.json', `"${name}" claims lane "${row0.lane}" whose authorized classes (${admitted.join(', ')}) are empty — its evidence rides ${Object.entries(sites).filter(([, v]) => v.length).map(([k, v]) => `${k}(${v.length})`).join(' + ')}`);
    }

    // lockfile parity (per-name)
    const lock = JSON.parse(read('package-lock.json'));
    const lockEntry = (lock.packages || {})[`node_modules/${name}`];
    if (!lockEntry || !lockEntry.version) {
        fail('lock:parity', 'package-lock.json', `"${name}" does not resolve in package-lock.json — npm ci reproducibility is broken for this manifest`);
    }
    if (pin && lockEntry && lockEntry.version) {
        const got = resolvedComponents(lockEntry.version);
        const want = resolvedComponents(pin);
        if (got && want && got[0] !== want[0]) {
            fail('lock:family', 'package-lock.json', `the lock resolves ${name}@${lockEntry.version} but the family pin is ${pin} — the installed major drifted from the recorded pin`);
        }
    }

    const kinds = Object.entries(sites).filter(([, v]) => v.length).map(([k, v]) => `${k}(${v.length})`).join(' + ') || 'NONE';
    console.log(`  [${(pkg.dependencies || {})[name] !== undefined ? 'runtime' : 'dev'}] ${name}: ${kinds}   lane ${row0.lane}`);
    console.log(`  note: ${row0.note}`);
    if (pin) console.log(`  pin: ${pin}${lockEntry ? ` (lock resolves ${lockEntry.version})` : ''}`);
    const fails = findings.filter((f) => f.level === 'fail');
    const warns = findings.filter((f) => f.level === 'warn');
    if (fails.length) {
        console.log('\n✗ PROBE FAILED:');
        for (const f of fails) console.log(`  - ${f.id} [${f.page}] ${f.message}`);
    } else {
        console.log(`✓ PROBE PASS — ${name} holds: ledgered, evidenced (lane ${row0.lane}), pin${pin ? ' honored' : 'less (non-family dep)'}${warns.length ? `, ${warns.length} honest warn${warns.length === 1 ? '' : 's'} ride along` : ''}`);
    }
    console.log('');
    probeExit();
}

function probeExit() {
    const fails = findings.filter((f) => f.level === 'fail');
    process.exitCode = fails.length > 0 ? 1 : 0;
}

// ---- the dev-chain audit (vant#540) ----
// npm's severity order; the lane's floor is `moderate` (the root gate's floor
// for what ships is `high`).
const SEVERITY = ['info', 'low', 'moderate', 'high', 'critical'];
const atFloor = (sev) => SEVERITY.indexOf(sev) >= SEVERITY.indexOf('moderate');

/**
 * The audit under test: an `npm audit --json` report, from a file (the test
 * seam, and how CI can reuse a cached report) or from npm itself.
 *
 * `npm audit` exits 1 when it finds something, so the JSON on stdout is the
 * answer either way. No JSON at all is a TOOL fault (exit 2): the build chain
 * was not audited, and that is never a clean bill.
 */
function npmAuditReport(auditFile) {
    if (auditFile) {
        try {
            return { json: JSON.parse(fs.readFileSync(path.resolve(auditFile), 'utf8')), source: path.basename(auditFile) };
        } catch (e) {
            return { fault: `${auditFile} is not readable JSON (${String(e.message).slice(0, 120)})` };
        }
    }
    const out = spawnSync('npm', ['audit', '--json', '--audit-level=moderate'], {
        cwd: ROOT, encoding: 'utf8', timeout: 180000, shell: process.platform === 'win32',
    });
    const text = String(out.stdout || '');
    const start = text.indexOf('{');
    if (start === -1) {
        const why = out.error ? out.error.message : String(out.stderr || 'no output');
        return { fault: `npm audit answered no JSON (${why.slice(0, 160)})` };
    }
    try {
        return { json: JSON.parse(text.slice(start)), source: 'npm audit --audit-level=moderate' };
    } catch (e) {
        return { fault: `npm audit JSON is unreadable (${String(e.message).slice(0, 120)})` };
    }
}

/** lockfile dev markers: `node_modules/x` -> true when the package is dev-only. */
function lockDevMarkers() {
    const marks = new Map();
    try {
        const lock = JSON.parse(read('package-lock.json') || '{}');
        for (const [key, entry] of Object.entries(lock.packages || {})) {
            if (!entry || typeof entry !== 'object') continue;
            marks.set(key, entry.dev === true);
        }
    } catch {
        // an unreadable lock marks nothing; the classification then fails closed
    }
    return marks;
}

/** Normalise npm's two report shapes into one advisory row. */
function advisoryRows(report) {
    const rows = [];
    const vulns = report && report.vulnerabilities;
    if (vulns && typeof vulns === 'object' && !Array.isArray(vulns)) {
        for (const [name, v] of Object.entries(vulns)) {
            const via = Array.isArray(v.via) ? v.via.filter((x) => x && typeof x === 'object') : [];
            const first = via[0] || {};
            rows.push({
                name,
                severity: String(v.severity || first.severity || 'unknown'),
                nodes: Array.isArray(v.nodes) ? v.nodes.slice() : [],
                direct: v.isDirect === true,
                title: String(first.title || name + ' advisory'),
                url: String(first.url || ''),
                range: String(v.range || first.range || ''),
                fix: v.fixAvailable === true ? 'available'
                    : (v.fixAvailable ? `${v.fixAvailable.name}@${v.fixAvailable.version}` : 'none'),
            });
        }
        return rows;
    }
    // npm 6 shape: advisories keyed by id
    for (const a of Object.values(report && report.advisories ? report.advisories : {})) {
        rows.push({
            name: a.module_name,
            severity: String(a.severity || 'unknown'),
            nodes: [`node_modules/${a.module_name}`],
            direct: false,
            title: String(a.title || 'advisory'),
            url: String(a.url || ''),
            range: String(a.vulnerable_versions || ''),
            fix: 'unknown',
        });
    }
    return rows;
}

/**
 * A row is DEV-ONLY when every node it names is a dev-only lock entry. An
 * empty node list fails closed as SHIPPED: the census never calls a tree it
 * cannot name a build-chain package.
 */
function devOnly(row, marks) {
    if (!row.nodes.length) return false;
    return row.nodes.every((n) => marks.get(n) === true);
}

function devChain({ auditFile, json }) {
    const got = npmAuditReport(auditFile);
    if (got.fault) {
        console.error(`✗ depstruct --dev: ${got.fault} — the build chain was NOT audited (tool fault, not a clean bill)`);
        process.exitCode = 2;
        return;
    }
    const marks = lockDevMarkers();
    const rows = advisoryRows(got.json);
    const all = [...marks.values()];
    const devPkgs = all.filter(Boolean).length;
    const prodPkgs = all.length - devPkgs;
    const dev = rows.filter((r) => devOnly(r, marks))
        .sort((a, b) => SEVERITY.indexOf(b.severity) - SEVERITY.indexOf(a.severity));
    const shipped = rows.filter((r) => !devOnly(r, marks));
    const devAtFloor = dev.filter((r) => atFloor(r.severity));
    // strict is the pin's proof: a dev advisory becomes the verdict.
    const level = strict && devAtFloor.length ? 'fail' : 'warn';
    const emitRows = [];
    for (const r of dev) {
        emitRows.push({
            id: 'dev:advisory',
            page: r.name,
            level: atFloor(r.severity) ? level : 'info',
            message: `dev-chain advisory: ${r.name} — ${r.severity}${r.direct ? ', direct' : ', transitive'} — ${r.title}`
                + (r.range ? ` (${r.range})` : '') + (r.url ? ` — ${r.url}` : '')
                + (atFloor(r.severity) ? '' : ' — below the moderate floor, reported not counted'),
        });
    }
    for (const r of shipped) {
        emitRows.push({
            id: 'shipped:advisory',
            page: r.name,
            level: 'info',
            message: `ships in the artifact: ${r.name} — ${r.severity} — ${r.title} (the root audit gate owns this row)`,
        });
    }

    if (json) {
        const severity = {};
        for (const s of SEVERITY) severity[s] = dev.filter((r) => r.severity === s).length;
        process.stdout.write(JSON.stringify({
            schema: 1,
            source: 'depstruct',
            version: 'depstruct-dev/1',
            generatedAt: new Date().toISOString().slice(0, 10),
            counts: { dev: dev.length, devAtFloor: devAtFloor.length, shipped: shipped.length, devPackages: devPkgs, prodPackages: prodPkgs },
            severity,
            strict,
            findings: emitRows,
            _census: {
                by: 'scripts/audit-deps.js --dev',
                from: got.source + ' + package-lock.json dev markers',
                legend: 'the dev chain is audited at moderate and REPORTED; --strict is what makes it a verdict',
            },
        }, null, 2) + '\n');
        process.exitCode = strict && devAtFloor.length ? 1 : 0;
        return;
    }

    console.log('\n🔧 DEV-CHAIN AUDIT (depstruct)\n');
    console.log(`  source:   ${got.source}`);
    console.log(`  packages: ${devPkgs} dev-only, ${prodPkgs} shipped`);
    console.log(`  advisories: ${dev.length} dev (${devAtFloor.length} at/above moderate), ${shipped.length} shipped`);
    for (const r of dev) {
        console.log(`  [dev]   ${r.name}${r.range ? '@' + r.range : ''} — ${r.severity} — ${r.title}${r.direct ? ' (direct)' : ''}`);
        if (r.fix && r.fix !== 'none' && r.fix !== 'unknown') console.log(`          fix: ${r.fix}`);
    }
    for (const r of shipped) {
        console.log(`  [ships] ${r.name} — ${r.severity} — ${r.title}`);
    }
    if (!devAtFloor.length) {
        console.log(`\n✓ DEV CHAIN CLEAN — no build-chain advisory at or above moderate across ${devPkgs} dev-only packages.`);
    } else if (strict) {
        console.log(`\n✗ DEV CHAIN FAILED (--strict): ${devAtFloor.length} dev advisory(ies) at or above moderate — the toolchain this repo trusts with its credentials is vulnerable.`);
    } else {
        console.log(`\n⚠ DEV CHAIN REPORTED (non-blocking): ${devAtFloor.length} dev advisory(ies) at or above moderate. The census reports; --strict makes it a verdict.`);
    }
    console.log('');
    process.exitCode = strict && devAtFloor.length ? 1 : 0;
}

// ---- dev-dep provenance (vant#540, acceptance 2) ----
// A PR that adds a dev dep now prints where that dep comes from: licence,
// publish age, maintainer count, repository. Informational only — it never
// changes the exit code, and a registry that cannot answer says so.
function getJson(url, timeoutMs = 8000) {
    return new Promise((resolve) => {
        let settled = false;
        const done = (v) => { if (!settled) { settled = true; resolve(v); } };
        const mod = url.startsWith('https:') ? require('https') : require('http');
        const req = mod.get(url, { headers: { accept: 'application/json', 'user-agent': 'vant-depstruct' } }, (res) => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                res.resume();
                getJson(new URL(res.headers.location, url).toString(), timeoutMs).then(done);
                return;
            }
            let body = '';
            res.setEncoding('utf8');
            res.on('data', (c) => {
                body += c;
                if (body.length > 4_000_000) { res.destroy(); done({ error: 'packument too large' }); }
            });
            res.on('end', () => {
                if (res.statusCode !== 200) return done({ error: `registry answered HTTP ${res.statusCode}` });
                try { done({ json: JSON.parse(body) }); } catch { done({ error: 'registry answered non-JSON' }); }
            });
        });
        req.setTimeout(timeoutMs, () => { req.destroy(); done({ error: `registry did not answer within ${timeoutMs}ms` }); });
        req.on('error', (e) => done({ error: e.message }));
    });
}

async function provenanceFor(name) {
    const at = name.lastIndexOf('@');
    const bare = at > 0 ? name.slice(0, at) : name;
    const wanted = at > 0 ? name.slice(at + 1) : '';
    const got = await getJson(`${REGISTRY}/${bare.replace('/', '%2F')}`);
    if (got.error) return { name: bare, error: got.error };
    const p = got.json || {};
    const version = wanted || (p['dist-tags'] && p['dist-tags'].latest) || '';
    const released = version && p.time ? p.time[version] : null;
    const ageDays = released ? Math.max(0, Math.floor((Date.now() - Date.parse(released)) / 86400000)) : null;
    let license = p.license;
    if (license && typeof license === 'object') license = license.type || license.name;
    const maintainers = Array.isArray(p.maintainers) ? p.maintainers.length : null;
    const repo = p.repository ? (typeof p.repository === 'string' ? p.repository : p.repository.url) : null;
    return { name: bare, version, license: license || 'unknown', released, ageDays, maintainers, repo };
}

function provenanceLine(r) {
    if (r.error) return `  ${r.name}: provenance UNAVAILABLE — ${r.error} (ask the registry, never guess)`;
    const age = r.ageDays === null ? 'publish age unknown' : `published ${String(r.released).slice(0, 10)} (${r.ageDays} day${r.ageDays === 1 ? '' : 's'} ago)`;
    const maint = r.maintainers === null ? 'maintainers unknown' : `${r.maintainers} maintainer${r.maintainers === 1 ? '' : 's'}`;
    return `  ${r.name}@${r.version || '?'}${r.declared ? ` (declared ${r.declared})` : ''} — ${r.license} — ${age} — ${maint}${r.repo ? ` — ${r.repo}` : ''}`;
}

async function provenanceOne(spec) {
    const r = await provenanceFor(spec);
    console.log('\n📋 DEP PROVENANCE (depstruct)\n');
    console.log(provenanceLine(r));
    console.log(`\n  lane: informational — the registry answers, the census does not guess. Source: ${REGISTRY}\n`);
}

async function provenanceDiff(prevFile) {
    let prev;
    try {
        prev = JSON.parse(fs.readFileSync(path.resolve(prevFile), 'utf8'));
    } catch (e) {
        console.error(`✗ depstruct --provenance-from: ${prevFile} is not readable JSON (${String(e.message).slice(0, 120)})`);
        process.exitCode = 2;
        return;
    }
    const cur = JSON.parse(read('package.json'));
    const added = [];
    for (const kind of ['dependencies', 'devDependencies']) {
        const before = prev[kind] || {};
        for (const [name, range] of Object.entries(cur[kind] || {})) {
            if (!(name in before)) added.push({ name, kind: kind === 'devDependencies' ? 'dev' : 'runtime', declared: range });
        }
    }
    console.log('\n📋 NEW-DEP PROVENANCE (depstruct)\n');
    console.log(`  previous: ${prevFile}`);
    const devCount = added.filter((a) => a.kind === 'dev').length;
    console.log(`  new deps: ${added.length} (${devCount} dev, ${added.length - devCount} runtime)`);
    if (!added.length) {
        console.log('\n✓ no new dependencies — nothing to look up.\n');
        return;
    }
    for (const a of added) {
        const r = await provenanceFor(a.name);
        r.declared = a.declared;
        console.log(`  [${a.kind}] ` + provenanceLine(r).trim());
    }
    console.log('\n  lane: informational — a new dep prints where it comes from before a reviewer trusts it.\n');
}

// ---- new-dep provenance check (known-gaps wave) ----
// For post-baseline deps only: fetch the registry packument for the resolved
// version, require a shape-valid integrity digest, registry signature, SLSA
// attestation descriptor and license match, then fetch the attestation bundle
// from the configured registry and verify the DSSE signature and subject
// name/version/sha512 binding. When VANT_DEPSTRUCT_TRUST_ROOT is set, the leaf
// certificate must chain to an exact pinned Fulcio root at the tlog time and
// the tlog logId and pinned tlog key must verify the Rekor inclusion proof and
// signed checkpoint; VANT_DEPSTRUCT_TRUST_ROOT_PREVIOUS stages a current +
// previous rollover and validFor windows are enforced. Pinned registry keys
// (VANT_DEPSTRUCT_REGISTRY_KEYS or trust-root registryKeys) verify
// dist.signatures over "name@version:integrity". Pinned TUF root metadata
// (VANT_DEPSTRUCT_TUF_ROOT + optional VANT_DEPSTRUCT_TUF_ROOT_PREVIOUS)
// verifies Ed25519 threshold signatures, expiry and explicit rollover/rollback
// rules; pinned local timestamp/snapshot/targets metadata
// (VANT_DEPSTRUCT_TUF_TIMESTAMP / _SNAPSHOT / _TARGETS) verifies role
// thresholds, expiry and hash/length chain bindings, and
// VANT_DEPSTRUCT_TUF_STATE persists the highest verified top-level and
// delegated versions across runs so a lower version is refused as a rollback.
// VANT_DEPSTRUCT_TUF_MIRROR fetches a bounded root rotation chain,
// timestamp/snapshot/targets and explicit or succinct delegated targets role
// files over the network with redirect, size and timeout bounds and verifies
// them through the same pinned-root, delegation and state-floor rules;
// VANT_DEPSTRUCT_TUF_TARGETS_DIR fetches and length/hash-verifies target
// artifacts after metadata verification; VANT_DEPSTRUCT_TUF_CACHE adds optional
// ETag/Last-Modified conditional requests without skipping any verification;
// VANT_DEPSTRUCT_PUBLISHER_IDENTITIES pins the bundle certificate SAN URI/email
// per new dependency (unset leaves publisher identity unverified). Zero
// post-baseline deps = pass with NO registry call after pin inputs validate. A
// registry or pinned-key/trust-root/TUF input fault is exit 2 (never a clean
// bill); a verification miss is exit 1.
async function provenanceCheck({ json = false } = {}) {
    let trustRoot = null;
    let tufPins = null;
    let publisherIdentities = null;
    try {
        trustRoot = loadTrustRoots(process.env);
        if (Object.prototype.hasOwnProperty.call(process.env, DEPSTRUCT_PUBLISHER_IDENTITIES_ENV)) {
            publisherIdentities = parsePublisherIdentities(
                process.env[DEPSTRUCT_PUBLISHER_IDENTITIES_ENV],
                DEPSTRUCT_PUBLISHER_IDENTITIES_ENV
            );
        }
        tufPins = await loadTufPinsAsync(process.env, { nowMs: NOW_MS });
    } catch (e) {
        console.error(`✗ depstruct --provenance-check: ${e.message} — nothing was verified (tool fault, not a clean bill)`);
        process.exitCode = 2;
        return 2;
    }
    let registryKeys = new Map();
    try {
        if (Object.prototype.hasOwnProperty.call(process.env, DEPSTRUCT_REGISTRY_KEYS_ENV)) {
            registryKeys = parseRegistryKeyRing(process.env[DEPSTRUCT_REGISTRY_KEYS_ENV], DEPSTRUCT_REGISTRY_KEYS_ENV);
        }
        if (trustRoot && trustRoot.registryKeys instanceof Map && trustRoot.registryKeys.size > 0) {
            registryKeys = _mergeRegistryKeys(registryKeys, trustRoot.registryKeys);
        }
    } catch (e) {
        console.error(`✗ depstruct --provenance-check: ${e.message} — nothing was verified (tool fault, not a clean bill)`);
        process.exitCode = 2;
        return 2;
    }
    const registryKeysPinned = registryKeys.size > 0;
    const publisherIdentitiesPinned = publisherIdentities instanceof Map && publisherIdentities.size > 0;
    const tufCheck = tufPins
        ? verifyTufPins(tufPins, { nowMs: NOW_MS })
        : { ok: true, findings: [], verifiedVersions: null, verifiedDelegatedVersions: {} };
    let tufTargetCheck = { ok: true, findings: [], fetched: [] };
    if (tufPins && tufPins.targetsDir && tufCheck.ok) {
        try {
            tufTargetCheck = await fetchTufTargets(tufPins, { timeoutMs: tufPins.remote && tufPins.remote.timeoutMs });
        } catch (e) {
            console.error(`✗ depstruct --provenance-check: ${e.message} — nothing was verified (tool fault, not a clean bill)`);
            process.exitCode = 2;
            return 2;
        }
    }
    const tufCheckComplete = {
        ...tufCheck,
        targetCheck: tufTargetCheck,
        ok: tufCheck.ok && tufTargetCheck.ok,
    };
    const tufSummary = tufSummaryText(tufPins, tufCheckComplete, { publisherIdentitiesPinned });
    let pkg;
    try {
        pkg = JSON.parse(read('package.json'));
    } catch (e) {
        console.error('✗ depstruct --provenance-check: package.json is not readable JSON — nothing was verified (tool fault, not a clean bill)');
        process.exitCode = 2;
        return 2;
    }
    let lock = {};
    try {
        lock = JSON.parse(read('package-lock.json') || '{}');
    } catch (e) {
        console.error('✗ depstruct --provenance-check: package-lock.json is not readable JSON — nothing was verified (tool fault, not a clean bill)');
        process.exitCode = 2;
        return 2;
    }
    const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
    const added = Object.keys(deps).filter((name) => !LEDGER_BASELINE.has(name)).sort();
    const findings = [];
    if (tufPins) {
        for (const f of tufCheck.findings) {
            findings.push({ id: f.id, page: null, level: 'fail', message: f.message });
        }
        for (const f of tufTargetCheck.findings) {
            findings.push({ id: f.id, page: null, level: 'fail', message: f.message });
        }
    }
    let faults = 0;
    for (const name of added) {
        const lockEntry = (lock.packages || {})[`node_modules/${name}`] || {};
        const version = lockEntry.version || String(deps[name] || '').replace(/^[\^~=v]+/, '');
        const row = LEDGER[name] || null;
        if (!version) {
            faults += 1;
            findings.push({ id: 'provenance:lock', page: name, level: 'fail', message: `"${name}" has no resolved version in package-lock.json — provenance cannot be checked` });
            continue;
        }
        if (publisherIdentitiesPinned && !publisherIdentities.has(name)) {
            findings.push({
                id: 'provenance:publisher',
                page: name,
                level: 'fail',
                message: `"${name}@${version}" has no pinned publisher identity in ${DEPSTRUCT_PUBLISHER_IDENTITIES_ENV}`,
            });
            continue;
        }
        const got = await getJson(`${REGISTRY}/${name.replace('/', '%2F')}`);
        if (got.error) {
            faults += 1;
            findings.push({ id: 'provenance:registry', page: name, level: 'fail', message: `"${name}@${version}" registry lookup failed: ${got.error} — nothing was verified for this dep` });
            continue;
        }
        const versions = isPlainObject(got.json && got.json.versions) ? got.json.versions : {};
        const entry = Object.prototype.hasOwnProperty.call(versions, version) && isPlainObject(versions[version])
            ? versions[version] : null;
        const dist = entry && isPlainObject(entry.dist) ? entry.dist : {};
        const structural = gradeProvenance(name, row, got.json, version, { registryKeys });
        for (const p of structural) {
            findings.push({ id: p.id, page: name, level: 'fail', message: p.message });
        }
        if (entry && structural.length === 0) {
            const info = attestationEntryInfo(name, version, dist.attestations);
            if (info.ok) {
                const gotBundle = await getJson(`${REGISTRY}${info.path}`);
                if (gotBundle.error) {
                    faults += 1;
                    findings.push({ id: 'provenance:registry', page: name, level: 'fail', message: `"${name}@${version}" attestation bundle lookup failed: ${gotBundle.error} — nothing was verified for this dep` });
                } else {
                    const pinnedIdentities = publisherIdentitiesPinned ? publisherIdentities.get(name) : null;
                    for (const p of gradeAttestationBundle(name, version, dist.integrity, gotBundle.json, info.predicateType, { trustRoot, publisherIdentities: pinnedIdentities })) {
                        findings.push({ id: p.id, page: name, level: 'fail', message: p.message });
                    }
                }
            }
        }
    }
    const fails = findings.length;
    const exitCode = faults > 0 ? 2 : (fails > 0 ? 1 : 0);
    if (tufPins && tufPins.cachePath && faults === 0 && fails === 0) {
        try {
            writeTufCache(tufPins.cachePath, tufPins.cacheEntries);
        } catch (e) {
            console.error(`✗ depstruct --provenance-check: ${e.message} — nothing was verified (tool fault, not a clean bill)`);
            process.exitCode = 2;
            return 2;
        }
    }
    if (tufPins && tufPins.statePath && faults === 0 && fails === 0) {
        try {
            writeTufState(tufPins.statePath, tufCheck.verifiedVersions, tufPins.state, tufCheck.verifiedDelegatedVersions);
        } catch (e) {
            console.error(`✗ depstruct --provenance-check: ${e.message} — nothing was verified (tool fault, not a clean bill)`);
            process.exitCode = 2;
            return 2;
        }
    }
    if (json) {
        process.stdout.write(JSON.stringify({
            schema: 1,
            source: 'depstruct',
            version: 'depstruct-provenance/1',
            generatedAt: new Date().toISOString().slice(0, 10),
            counts: { checked: added.length, failed: fails, baseline: LEDGER_BASELINE.size },
            findings,
            _census: {
                by: 'scripts/audit-deps.js --provenance-check',
                from: 'registry packument (VANT_DEPSTRUCT_REGISTRY) + package-lock.json + LEDGER',
                legend: trustRoot
                    ? `integrity-bound SLSA bundle check: dist.integrity sha512 + subject name/version/digest match + DSSE signature against the bundle certificate + certificate issuer/integratedTime consistency + pinned Fulcio certificate chain against VANT_DEPSTRUCT_TRUST_ROOT root fingerprint${trustRoot.rollover ? ' (current + previous staged rollover)' : ''} + pinned tlog logId + Rekor inclusion proof and signed checkpoint against the pinned tlog public key + ${registryKeysPinned ? 'pinned registry integrity signatures' : 'well-shaped dist.signatures (registry keys unverified)'} + license match${publisherIdentitiesPinned && !tufSummary ? ' + publisher identity pins enforced for new deps' : ''}; ${tufSummary || 'TUF update framework not verified'}; baseline rows exempt; zero new deps makes no registry call`
                    : `integrity-bound SLSA bundle check: dist.integrity sha512 + subject name/version/digest match + DSSE signature against the bundle certificate + certificate issuer/integratedTime consistency + well-shaped dist.signatures${registryKeysPinned ? ' + pinned registry integrity signatures' : ' (registry keys unverified)'} + license match; full Sigstore trust root/Rekor inclusion chain not verified${registryKeysPinned ? '; pinned registry signatures verified' : ''}${tufSummary ? '; ' + tufSummary : (publisherIdentitiesPinned ? '; publisher identity pins enforced for new deps' : '')}; baseline rows exempt; zero new deps makes no registry call`,
            },
        }, null, 2) + '\n');
        process.exitCode = exitCode;
        return exitCode;
    }
    console.log('\n📋 DEP PROVENANCE CHECK (depstruct)\n');
    console.log(`  new deps: ${added.length}   baseline exempt: ${LEDGER_BASELINE.size}   failed: ${fails}   registry faults: ${faults}`);
    const trustState = trustRoot
        ? `pinned Fulcio chain + Rekor inclusion/checkpoint verified${trustRoot.rollover ? ' (current + previous rollover)' : ''}${registryKeysPinned ? ' + pinned registry integrity signatures verified' : ' (registry keys unverified)'}; ${tufSummary || (publisherIdentitiesPinned ? 'publisher identity pins enforced for new deps; TUF updates not verified' : 'TUF updates not verified')}`
        : `unverified (VANT_DEPSTRUCT_TRUST_ROOT unset; full Sigstore trust chain not verified)${registryKeysPinned ? '; pinned registry integrity signatures verified' : ''}${tufSummary ? '; ' + tufSummary : (publisherIdentitiesPinned ? '; publisher identity pins enforced for new deps' : '')}`;
    console.log(`  trust root: ${trustState}`);
    if (!added.length) {
        if (fails > 0) {
            for (const f of findings.filter((x) => !x.page)) console.log(`  ✗ ${f.id}: ${f.message}`);
            console.log(`\n✗ DEP PROVENANCE FAILED — ${fails} finding(s); a new dependency must carry registry provenance and match its ledger row.\n`);
            process.exitCode = exitCode;
            return exitCode;
        }
        console.log('\n✓ DEP PROVENANCE PASS — 0 new dependencies (baseline rows exempt); no registry call was needed.\n');
        process.exitCode = 0;
        return 0;
    }
    for (const name of added) {
        const mine = findings.filter((f) => f.page === name);
        const row = LEDGER[name] || {};
        const version = ((lock.packages || {})[`node_modules/${name}`] || {}).version || '?';
        console.log(`  ${mine.length ? '✗' : '✓'} ${name}@${version}${row.license ? ` — declared ${row.license}` : ''}`);
        for (const f of mine) console.log(`      ${f.id}: ${f.message}`);
    }
    for (const f of findings.filter((x) => !x.page)) console.log(`  ✗ ${f.id}: ${f.message}`);
    if (faults > 0) {
        console.log(`\n✗ DEP PROVENANCE NOT VERIFIED — ${faults} registry fault(s); this is a tool fault, not a clean bill.\n`);
    } else if (fails > 0) {
        console.log(`\n✗ DEP PROVENANCE FAILED — ${fails} finding(s); a new dependency must carry registry provenance and match its ledger row.\n`);
    } else {
        console.log(trustRoot
            ? `\n✓ DEP PROVENANCE PASS — ${added.length} new dep${added.length === 1 ? '' : 's'} verified (integrity-bound attestation + DSSE signature + pinned Fulcio chain${trustRoot.rollover ? ' (current + previous rollover)' : ''} + pinned tlog logId + Rekor inclusion proof/signed checkpoint + ${registryKeysPinned ? 'pinned registry integrity signatures' : 'well-shaped registry signatures (registry keys unverified)'} + license; ${tufSummary || 'TUF update framework not verified'}).\n`
            : `\n✓ DEP PROVENANCE PASS — ${added.length} new dep${added.length === 1 ? '' : 's'} verified (integrity-bound attestation + DSSE signature + license${registryKeysPinned ? ' + pinned registry integrity signatures' : ''}${tufSummary ? '; ' + tufSummary : ''}; full Sigstore trust chain not verified).\n`);
    }
    process.exitCode = exitCode;
    return exitCode;
}

// ---- admission over a candidate manifest (vant#541) ----
// `--require-new --manifest <package.json>` grades the merge result without
// touching the live tree. Only deps outside the baseline are judged, so the
// existing 17 rows pass unchanged by construction. A post-baseline row must
// also pass the review clock (reviewedAt/reviewedBy/reviewBy current).
function admission(manifestRel, opts = {}) {
    let pkg;
    try {
        pkg = JSON.parse(fs.readFileSync(path.resolve(ROOT, manifestRel), 'utf8'));
    } catch (e) {
        console.error(`✗ depstruct --require-new: ${manifestRel} is not readable JSON (${String(e.message).slice(0, 120)})`);
        process.exitCode = 2;
        return null;
    }
    const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
    const declared = Object.keys(deps);
    const added = declared.filter((name) => !LEDGER_BASELINE.has(name)).sort();
    let failed = 0;
    for (const name of added) {
        const verdict = checkNewDep(name, LEDGER[name], { declared: deps[name] });
        const review = LEDGER[name] && typeof LEDGER[name] === 'object'
            ? checkDepReview(name, LEDGER[name], { nowMs: opts.nowMs })
            : { ok: false, problems: [] };
        if (verdict.ok && review.ok) {
            row('admission:pass', manifestRel, 'info', `"${name}" is a new dependency with a complete ledger row and a current review (lane ${LEDGER[name].lane}, ${LEDGER[name].size}, reviewBy ${LEDGER[name].reviewBy})`);
        } else {
            failed += 1;
            for (const problem of verdict.problems) fail('admission:new-dep', manifestRel, problem);
            for (const problem of review.problems) fail('admission:review', manifestRel, problem);
        }
    }
    return { manifestRel, declared, deps, added, failed };
}

function summarizeAdmission(actx) {
    console.log('\n🔐 DEP ADMISSION (depstruct)\n');
    console.log(`  manifest: ${actx.manifestRel}`);
    console.log(`  baseline: ${LEDGER_BASELINE.size} ledger rows unchanged`);
    console.log(`  new deps: ${actx.added.length}`);
    for (const name of actx.added) {
        const good = !findings.some((f) => f.level === 'fail' && f.message.includes(`"${name}"`));
        console.log(`  ${good ? '✓' : '✗'} ${name}: ${actx.deps[name]}`);
    }
    console.log('');
    const fails = findings.filter((f) => f.level === 'fail');
    if (fails.length) {
        console.log('✗ DEP ADMISSION FAILED:');
        for (const f of fails) console.log(`  - ${f.id} [${f.page}] ${f.message}`);
        console.log('\n  a new dependency needs lane, license, why, size and alternatives — and its size must fit the lane budget — plus a current review (reviewedAt, reviewedBy, reviewBy within ' + MAX_REVIEW_DAYS + ' days).');
        process.exitCode = 1;
    } else {
        console.log(`✓ DEP ADMISSION PASS — ${actx.added.length} new dep${actx.added.length === 1 ? '' : 's'}, baseline ${LEDGER_BASELINE.size} unchanged.`);
    }
}

function summarize({ pkg, declared, ledgerNames }) {
    // the human census table + verdict
    const counts = {
        fail: findings.filter((f) => f.level === 'fail').length,
        warn: findings.filter((f) => f.level === 'warn').length,
        info: findings.filter((f) => f.level === 'info').length,
        deps: declared.length,
        ledger: ledgerNames.length,
    };

    console.log('\n📦 DEPENDENCY LEDGER (depstruct)\n');
    console.log(`  declared: ${counts.deps}   ledger rows: ${counts.ledger}   fail: ${counts.fail}   warn: ${counts.warn}`);
    for (const name of Object.keys({ ...(pkg.dependencies || {}) })) {
        const sites = evidenceFor(name);
        const kinds = Object.entries(sites).filter(([, v]) => v.length).map(([k, v]) => `${k}(${v.length})`).join(' + ') || 'NONE';
        console.log(`  [runtime] ${name}: ${kinds}`);
    }
    for (const name of Object.keys({ ...(pkg.devDependencies || {}) })) {
        const sites = evidenceFor(name);
        const kinds = Object.entries(sites).filter(([, v]) => v.length).map(([k, v]) => `${k}(${v.length})`).join(' + ') || 'NONE';
        console.log(`  [dev]     ${name}: ${kinds}   lane ${LEDGER[name] ? LEDGER[name].lane : 'UNLEDGERED'}`);
    }
    for (const a of ADJACENT) console.log(`  [adjacent] ${a.name}: ${a.why}`);
    console.log('');

    if (counts.fail > 0) {
        console.log('✗ DEP LEDGER FAILED:');
        for (const f of findings.filter((x) => x.level === 'fail')) {
            console.log(`  - ${f.id} [${f.page}] ${f.message}`);
        }
        console.log('\n  the never-add law: a dependency ride requires a conscious ledger row, evidence of its lane, and the family pin.');
        process.exitCode = 1;
    } else {
        console.log(`✓ DEP LEDGER PASS — ${counts.deps} declared deps, all ledgered, evidenced, and lockfile-resolved${counts.warn ? ` (${counts.warn} honest warn${counts.warn === 1 ? '' : 's'} ride the census)` : ''}.`);
    }
}

function emit({ declared, ledgerNames }) {
    const counts = {
        fail: findings.filter((f) => f.level === 'fail').length,
        warn: findings.filter((f) => f.level === 'warn').length,
        info: findings.filter((f) => f.level === 'info').length,
        deps: declared.length,
        ledger: ledgerNames.length,
    };
    const emitObj = {
        schema: 1,
        source: 'depstruct',
        version: 'depstruct-census/1',
        generatedAt: new Date().toISOString().slice(0, 10),
        counts,
        findings: findings.map((f) => ({ id: f.id, page: f.page, level: f.level, message: f.message })),
        _census: {
            by: 'scripts/audit-deps.js',
            from: 'package.json + package-lock.json + eslint.config.mjs + lib/bin/scripts/test + .github/workflows + packs/README.md + govstruct/compliance/vant.json',
            legend: 'the census runs offline over files on disk; the ledger is the law — a dep rides only through a conscious LEDGER row with lane + honest note',
        },
    };
    process.stdout.write(JSON.stringify(emitObj, null, 2) + '\n');
    process.exitCode = counts.fail > 0 ? 1 : 0;
}

const probeIdx = process.argv.indexOf('--probe');
const probeName = probeIdx !== -1 ? (process.argv[probeIdx + 1] || '').trim() : null;
const auditFileIdx = process.argv.indexOf('--audit-file');
const auditFile = auditFileIdx !== -1 ? (process.argv[auditFileIdx + 1] || '').trim() : null;
const manifestIdx = process.argv.indexOf('--manifest');
const manifestPath = manifestIdx !== -1 ? (process.argv[manifestIdx + 1] || '').trim() : null;
const provIdx = process.argv.indexOf('--provenance');
const provSpec = provIdx !== -1 ? (process.argv[provIdx + 1] || '').trim() : null;
const provFromIdx = process.argv.indexOf('--provenance-from');
const provFrom = provFromIdx !== -1 ? (process.argv[provFromIdx + 1] || '').trim() : null;
const provenanceCheckMode = process.argv.includes('--provenance-check');
const nowIdx = process.argv.indexOf('--now');
const nowRaw = nowIdx !== -1 ? (process.argv[nowIdx + 1] || '').trim() : null;

function usage(msg) {
    console.error(`usage: ${msg}`);
    process.exit(2);
}

if (probeIdx !== -1 && !probeName) usage('node scripts/audit-deps.js [--json] [--probe <dep-name>] — --probe needs the name of a declared dep or adjacent record');
if (auditFileIdx !== -1 && !auditFile) usage('--audit-file needs the path of an `npm audit --json` report');
if (manifestIdx !== -1 && !manifestPath) usage('--manifest needs the path of a candidate package.json');
if (manifestPath && (devMode || provSpec || provFrom)) usage('--manifest is the admission lane — run it alone, with --require-new');
if (requireNew && !manifestPath && (devMode || provSpec || provFrom)) usage('--require-new is the admission lane — run it alone or with --manifest');
if (provIdx !== -1 && !provSpec) usage('--provenance needs a dep name, optionally name@version');
if (provFromIdx !== -1 && !provFrom) usage('--provenance-from needs the path of a previous package.json');
if (nowIdx !== -1 && !nowRaw) usage('--now needs a YYYY-MM-DD date');
if (nowRaw !== null && parseDay(nowRaw) === null) usage('--now is not a readable YYYY-MM-DD date: ' + nowRaw);
if (provenanceCheckMode && (requireNew || devMode || probeName !== null || provSpec || provFrom || manifestPath || auditFile !== null
    || process.argv.includes('--provenance') || process.argv.includes('--provenance-from') || process.argv.indexOf('--probe') !== -1
    || process.argv.indexOf('--audit-file') !== -1 || process.argv.indexOf('--manifest') !== -1)) {
    usage('--provenance-check is its own lane — run it alone, optionally with --json');
}
if (devMode && probeName) usage('--dev and --probe are separate lanes — run them one at a time');
if (devMode && (provSpec || provFrom)) usage('--dev and --provenance are separate lanes — run them one at a time');
if (provSpec && provFrom) usage('--provenance and --provenance-from are separate lanes — run them one at a time');
const NOW_MS = nowRaw !== null ? parseDay(nowRaw) : Date.now();

if (require.main === module) {
    if (provenanceCheckMode) {
        provenanceCheck({ json: asJson }).catch((e) => { console.error(`✗ depstruct --provenance-check: ${e.message}`); process.exitCode = 2; });
    } else if (requireNew && manifestPath) {
        const actx = admission(manifestPath, { nowMs: NOW_MS });
        if (actx) {
            if (asJson) emit({ declared: actx.declared, ledgerNames: Object.keys(LEDGER) });
            else summarizeAdmission(actx);
        }
    } else if (devMode) {
        devChain({ auditFile, json: asJson });
    } else if (provSpec) {
        provenanceOne(provSpec).catch((e) => { console.error(`✗ depstruct --provenance: ${e.message}`); process.exitCode = 2; });
    } else if (provFrom) {
        provenanceDiff(provFrom).catch((e) => { console.error(`✗ depstruct --provenance-from: ${e.message}`); process.exitCode = 2; });
    } else {
        const ctx = census({ nowMs: NOW_MS });
        if (probeName) probe(probeName);
        else if (asJson) emit(ctx);
        else summarize(ctx);
    }
}

// The test seam: the admission math is pure, so a pin can grade a candidate
// row without editing the live ledger.
module.exports = {
    LEDGER,
    LEDGER_BASELINE,
    NEW_DEP_FIELDS,
    SIZE_BUDGET_BYTES,
    MAX_REVIEW_DAYS,
    REVIEW_FIELDS,
    parseSize,
    parseDay,
    checkNewDep,
    checkDepReview,
    gradeProvenance,
    gradeAttestationBundle,
    DEPSTRUCT_TRUST_ROOT_ENV,
    DEPSTRUCT_TRUST_ROOT_PREVIOUS_ENV,
    DEPSTRUCT_REGISTRY_KEYS_ENV,
    DEPSTRUCT_TUF_ROOT_ENV,
    DEPSTRUCT_TUF_ROOT_PREVIOUS_ENV,
    DEPSTRUCT_TUF_TIMESTAMP_ENV,
    DEPSTRUCT_TUF_SNAPSHOT_ENV,
    DEPSTRUCT_TUF_TARGETS_ENV,
    DEPSTRUCT_TUF_STATE_ENV,
    DEPSTRUCT_TUF_MIRROR_ENV,
    DEPSTRUCT_TUF_MIRROR_TIMEOUT_MS_ENV,
    DEPSTRUCT_TUF_CACHE_ENV,
    DEPSTRUCT_TUF_TARGETS_DIR_ENV,
    DEPSTRUCT_PUBLISHER_IDENTITIES_ENV,
    TUF_MIRROR_DEFAULT_TIMEOUT_MS,
    TUF_MIRROR_MAX_BYTES,
    TUF_TARGETS_MAX_FILES,
    TUF_TARGET_MAX_BYTES,
    TUF_STATE_SCHEMA,
    TUF_STATE_SCHEMA_V1,
    TUF_CACHE_SCHEMA,
    TUF_ROOT_MAX_UPDATES,
    TUF_DELEGATION_MAX_DEPTH,
    TUF_DELEGATION_MAX_ROLES,
    parseTrustRoot,
    loadTrustRoot,
    loadTrustRoots,
    mergeTrustRoots,
    parseRegistryKeyRing,
    parseTufRoot,
    parseTufMetadata,
    parseTufState,
    parseTufCache,
    parsePublisherIdentities,
    tufDelegationAllowsTarget,
    tufSuccinctRoleName,
    verifyTufRoot,
    verifyTufRoots,
    verifyTufPins,
    tufSummaryText,
    writeTufState,
    loadTufRoot,
    loadTufRoots,
    loadTufMetadata,
    loadTufPins,
    loadTufPinsAsync,
    parseTufMirrorUrl,
    fetchTufUrl,
    fetchTufRemote,
    fetchTufTargets,
};
