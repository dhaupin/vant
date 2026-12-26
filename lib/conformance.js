'use strict';

/**
 * The conformance evidence bundle (vant#566).
 *
 * `tests/iso9001-carriers.test.js` proves the mechanisms EXIST: it walks each
 * clause against a live carrier run. That is a capability report. An operator
 * cannot hand a test file to an auditor, date it, or anchor it, so this module
 * produces the other artefact: a dated, hashed bundle built from what THIS
 * brain actually did.
 *
 * The shape of a bundle
 *   manifest.json          the index: profile, window, counts, per-clause
 *                          verdict, the sha256 of every other entry
 *   matrix.json            the clause matrix, no hashes
 *   evidence/<clause>.json one dated record list per clause
 *
 * What counts as evidence — said plainly, because it is the honest limit
 *   A row is evidence for a clause when its DATED surface is the surface the
 *   clause's mechanism lives on (`lib/traveler.js` and `lib/carriers.js` rows
 *   for traveler/carrier clauses, `lib/audit.js` rows for audit clauses), or
 *   when the row's text names a typed code the clause's `record` names. A row
 *   proves the mechanism RAN at that time; it does not prove the clause is
 *   satisfied. A clause with no matching row in the window is reported
 *   `UNEVIDENCED`, never assumed.
 *
 * What it cannot do
 *   Without a key, a bundle proves internal consistency (a flipped record
 *   fails), not authorship: someone who rewrites a record AND its hash in the
 *   manifest produces a consistent bundle. With VANT_TOKEN_SECRET set, the
 *   manifest carries an HMAC and a rewrite fails. The limitation is written
 *   into the manifest itself so a reader sees it without reading this file.
 */

const path = require('path');

const errors = require('./error');
const hash = require('./hash');
const zip = require('./zip-store');

const ROOT = path.resolve(__dirname, '..');

const PROFILES = {
    iso9001: {
        registry: 'lib/conformance/iso9001.json',
        standard: 'ISO 9001:2015'
    },
    // ISO/IEC 27001:2022 Annex A. Same bundle machinery, same row rule; the
    // clause ids are `A.<n>.<n>` and the map declares that prefix.
    iso27001: {
        registry: 'lib/conformance/iso27001.json',
        standard: 'ISO/IEC 27001:2022 Annex A'
    }
};

const SCHEMA = 1;
const KIND = 'vant-conformance-bundle';
const MAX_ROWS_PER_CLAUSE = 200;
const CODE_RE = /\bE_[A-Z][A-Z0-9_]*\b/g;

const CODES = {
    PROFILE: 'E_CONFORMANCE_PROFILE',
    WINDOW: 'E_CONFORMANCE_WINDOW',
    EVIDENCE: 'E_CONFORMANCE_EVIDENCE',
    BUNDLE: 'E_CONFORMANCE_BUNDLE',
    VERIFY: 'E_CONFORMANCE_VERIFY',
    HMAC: 'E_CONFORMANCE_HMAC'
};

function coded(code, message) {
    return new errors.VantError(message, { code, retryable: false });
}

/**
 * The fs surface belongs to the CALLER, not to this module.
 *
 * scripts/audit-runtime.js ratchets every `lib/` fs call site, and a builder
 * that reads two ledgers and one directory does not need to be the thing that
 * knows about disks: bin/conform.js supplies the adapter (tests supply their
 * own). Growth of the census is refused, so the calls moved rather than the
 * ceiling.
 *
 * @param {object} options
 * @returns {{readFile: Function, readdir: Function}}
 */
function _io(options) {
    const io = options && options.io;
    if (!io || typeof io.readFile !== 'function' || typeof io.readdir !== 'function') {
        throw coded(CODES.BUNDLE, 'an io adapter is required ({readFile, readdir}) - the fs calls live in bin/conform.js');
    }
    return io;
}

/** @returns {string[]} the typed codes a clause's `record` names */
function codesIn(text) {
    return Array.from(new Set(String(text || '').match(CODE_RE) || []));
}

/** The surface a clause's mechanism lives on: the module's basename. */
function surfaceOf(clause) {
    const ref = clause && clause.mechanism && clause.mechanism.path;
    return ref ? path.basename(ref, '.js') : '';
}

function slugOf(clauseId) {
    return String(clauseId).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

/**
 * RUNTIME shape check of the shipped clause map.
 *
 * The deep gate is scripts/conformance-registry.js (vant#567): it also proves a
 * row's `test` walks its clause. That half cannot run here — a published
 * package ships lib/, bin/ and web/, never tests/ — so the command checks the
 * part it can honour wherever it runs, and the dev gate keeps the rest.
 *
 * @returns {{ok: boolean, problems: string[], clauses: object[], gaps: object[]}}
 */
function _validateMap(map) {
    const problems = [];
    if (!map || typeof map !== 'object' || Array.isArray(map)) {
        return { ok: false, problems: ['the map is not an object'], clauses: [], gaps: [] };
    }
    if (map.schema !== 1) problems.push('unsupported schema ' + JSON.stringify(map.schema));
    if (!Array.isArray(map.clauses)) return { ok: false, problems: problems.concat('no clauses array'), clauses: [], gaps: [] };
    const seen = new Set();
    const clauses = [];
    for (const [index, row] of map.clauses.entries()) {
        const label = (row && row.clause) || ('clauses[' + index + ']');
        if (!row || typeof row !== 'object' || Array.isArray(row)) {
            problems.push(label + ': the row is not an object');
            continue;
        }
        for (const key of ['clause', 'title', 'record', 'test']) {
            if (typeof row[key] !== 'string' || !row[key].trim()) problems.push(label + ": the row has no '" + key + "'");
        }
        if (!row.mechanism || typeof row.mechanism.path !== 'string' || !row.mechanism.path) {
            problems.push(label + ': the row names no mechanism path');
        }
        if (seen.has(row.clause)) problems.push(label + ': the same clause id appears twice');
        seen.add(row.clause);
        clauses.push({
            clause: row.clause,
            title: row.title || '',
            mechanism: row.mechanism || {},
            record: row.record || '',
            test: row.test || '',
            note: typeof row.note === 'string' ? row.note : ''
        });
    }
    const gaps = [];
    for (const [index, gap] of (Array.isArray(map.gaps) ? map.gaps : []).entries()) {
        const label = (gap && gap.clause) || ('gaps[' + index + ']');
        if (!gap || typeof gap !== 'object' || typeof gap.why !== 'string' || !gap.why.trim()) {
            problems.push(label + ': a gap must say why it has no mechanism');
            continue;
        }
        gaps.push({ clause: gap.clause, title: gap.title || '', why: gap.why });
    }
    return { ok: problems.length === 0, problems, clauses, gaps };
}

/**
 * Resolve a profile's clause matrix from its shipped map (shape-checked by
 * _validateMap; the deep test-binding gate runs in scripts/ on a dev tree).
 * @returns {{profile: string, standard: string, clauses: object[], gaps: object[]}}
 */
function matrix(profile = 'iso9001', options = {}) {
    const spec = Object.prototype.hasOwnProperty.call(PROFILES, profile) ? PROFILES[profile] : null;
    if (!spec) {
        throw coded(CODES.PROFILE, 'unknown profile ' + JSON.stringify(profile) + ' (known: ' + Object.keys(PROFILES).join(', ') + ')');
    }
    const root = options.root || ROOT;
    const io = _io(options);
    const file = path.join(root, spec.registry);
    let parsed;
    try {
        parsed = JSON.parse(io.readFile(file));
    } catch (e) {
        throw coded(CODES.PROFILE, 'the conformance map ' + spec.registry + ' is unreadable: ' + e.message.split('\n')[0]);
    }
    const result = _validateMap(parsed);
    if (!result.ok) {
        throw coded(CODES.PROFILE, 'the conformance map has ' + result.problems.length + ' problem(s): ' + result.problems.slice(0, 5).join('; '));
    }
    return { profile, standard: spec.standard, clauses: result.clauses, gaps: result.gaps };
}

function _readJson(file, what, io) {
    try {
        return JSON.parse(io.readFile(file));
    } catch (e) {
        if (e.code === 'ENOENT') return null;
        throw coded(CODES.EVIDENCE, 'the ' + what + ' is unreadable (' + file + '): ' + e.message.split('\n')[0]);
    }
}

/**
 * Read what this brain actually recorded: the traveler pin ledger, the
 * retained traveler bodies (their landed steps), and the audit ledger.
 * A damaged store REFUSES; it is never read as "no evidence".
 * @returns {Array<{source: string, surfaces: string[], at: number, text: string, ref: string}>}
 */
function collect(options = {}) {
    const io = _io(options);
    const rows = [];
    const ledgerPath = require('./traveler')._ledgerPath();

    // (1) the pin ledger: one row per persisted document
    const ledger = _readJson(ledgerPath, 'traveler pin ledger', io);
    if (ledger && ledger.kind && ledger.kind !== 'vant-protocol-state') {
        throw coded(CODES.EVIDENCE, 'the traveler ledger at ' + ledgerPath + ' is not this brain\'s store (kind ' + JSON.stringify(ledger.kind) + ')');
    }
    for (const row of (ledger && Array.isArray(ledger.travelers) ? ledger.travelers : [])) {
        if (!row || typeof row.id !== 'string') continue;
        rows.push({
            source: 'traveler-ledger',
            surfaces: ['traveler'],
            at: Number(row.ts) || 0,
            text: 'traveler ' + row.id + ' (' + (row.tr || 'schema?') + ') from ' + (row.from || '?'),
            ref: row.id
        });
    }

    // (2) the retained bodies: every landed station is a dated carrier step
    const bodyDir = path.join(path.dirname(ledgerPath), 'travelers');
    let names = [];
    try {
        names = io.readdir(bodyDir);
    } catch (e) {
        if (e.code !== 'ENOENT') throw coded(CODES.EVIDENCE, 'the traveler body store is unreadable (' + bodyDir + '): ' + e.message.split('\n')[0]);
    }
    for (const name of names.sort()) {
        if (!name.endsWith('.json')) continue;
        const file = path.join(bodyDir, name);
        const packet = _readJson(file, 'traveler body ' + name, io);
        if (!packet || !Array.isArray(packet.steps)) continue;
        for (const step of packet.steps) {
            if (!step || typeof step !== 'object') continue;
            rows.push({
                source: 'traveler-step',
                surfaces: ['traveler', 'carriers'],
                at: Number(step.ts) || 0,
                text: 'station ' + (step.seq === undefined ? '?' : step.seq) + ' ' + (step.op || '?') + ' by ' + (step.by || '?'),
                ref: String(packet.id) + ':' + (step.seq === undefined ? '?' : step.seq)
            });
        }
    }

    // (3) the audit ledger: the dated row per logged action
    let entries = [];
    try {
        const trail = require('./audit').getLedger();
        entries = trail && Array.isArray(trail.entries) ? trail.entries : [];
    } catch (e) {
        throw coded(CODES.EVIDENCE, 'the audit ledger is unreadable: ' + e.message.split('\n')[0]);
    }
    for (const entry of entries) {
        if (!entry || typeof entry !== 'object') continue;
        const at = Date.parse(entry.timestamp);
        rows.push({
            source: 'audit',
            surfaces: ['audit'],
            at: Number.isFinite(at) ? at : 0,
            text: String(entry.action || '?') + ' ' + JSON.stringify(entry.data === undefined ? null : entry.data),
            ref: 'audit:' + (entry.seq === undefined ? '?' : entry.seq)
        });
    }

    return rows.sort((a, b) => a.at - b.at);
}

/**
 * Rows that count as evidence for one clause, per the rule in the header.
 * @returns {object[]} capped copies
 */
function evidenceFor(clause, rows) {
    const surface = surfaceOf(clause);
    const codes = codesIn(clause.record);
    const hits = rows.filter((row) => row.surfaces.includes(surface) || codes.some((code) => row.text.includes(code)));
    return hits.slice(-MAX_ROWS_PER_CLAUSE).map((row) => ({
        source: row.source,
        at: new Date(row.at).toISOString(),
        text: row.text,
        ref: row.ref
    }));
}

function parseSince(value, now = Date.now()) {
    if (value === undefined || value === null || value === '') return new Date(now - 30 * 24 * 60 * 60 * 1000);
    const text = String(value);
    const parsed = /^\d{4}-\d{2}-\d{2}$/.test(text) ? Date.parse(text + 'T00:00:00.000Z') : Date.parse(text);
    if (!Number.isFinite(parsed)) {
        throw coded(CODES.WINDOW, '--since is not a date: ' + JSON.stringify(text) + ' (use YYYY-MM-DD or an ISO timestamp)');
    }
    return new Date(parsed);
}

function _manifestHmac(body, secret) {
    const Encrypt = require('./encrypt');
    return Encrypt.hmacSign(JSON.stringify(body), secret);
}

/**
 * Build an evidence bundle from this brain.
 *
 * @param {{profile?: string, since?: string|number, out: string, now?: number, secret?: string, io: object}} options
 * @returns {{ok: boolean, out: string, counts: object, unevidenced: string[], digest: string, archive: Buffer}}
 *   The archive is RETURNED, not written: the caller owns the disk (see _io).
 */
function build(options = {}) {
    const out = options.out;
    if (typeof out !== 'string' || !out.trim()) {
        throw coded(CODES.BUNDLE, 'an output path is required (--out <file.zip>)');
    }
    const io = _io(options);
    const now = Number.isFinite(options.now) ? options.now : Date.now();
    const since = parseSince(options.since, now);
    const secret = typeof options.secret === 'string' ? options.secret : process.env.VANT_TOKEN_SECRET;
    const profile = matrix(options.profile || 'iso9001', { io });
    const rows = collect({ io }).filter((row) => row.at >= since.getTime());

    const clauses = [];
    const files = [];
    for (const clause of profile.clauses) {
        const evidence = evidenceFor(clause, rows);
        const entry = {
            clause: clause.clause,
            title: clause.title,
            record: clause.record,
            mechanism: clause.mechanism.path,
            verdict: evidence.length ? 'EVIDENCED' : 'UNEVIDENCED',
            count: evidence.length,
            evidence
        };
        clauses.push(entry);
        files.push({ name: 'evidence/' + slugOf(clause.clause) + '.json', data: JSON.stringify(entry, null, 2) + '\n' });
    }

    const unevidenced = clauses.filter((c) => c.verdict === 'UNEVIDENCED').map((c) => c.clause);
    const matrixFile = {
        schema: SCHEMA,
        kind: 'vant-conformance-matrix',
        profile: profile.profile,
        standard: profile.standard,
        since: since.toISOString(),
        builtAt: new Date(now).toISOString(),
        clauses: clauses.map((c) => ({
            clause: c.clause, title: c.title, verdict: c.verdict, count: c.count, mechanism: c.mechanism
        })),
        gaps: profile.gaps
    };
    files.push({ name: 'matrix.json', data: JSON.stringify(matrixFile, null, 2) + '\n' });

    const entries = files.map((file) => ({
        name: file.name,
        bytes: Buffer.byteLength(file.data),
        sha256: hash.sha256(file.data)
    }));

    const manifest = {
        schema: SCHEMA,
        kind: KIND,
        profile: profile.profile,
        standard: profile.standard,
        since: since.toISOString(),
        builtAt: new Date(now).toISOString(),
        counts: {
            clauses: clauses.length,
            evidenced: clauses.length - unevidenced.length,
            unevidenced: unevidenced.length,
            records: clauses.reduce((sum, c) => sum + c.count, 0),
            // Controls the map names as having no mechanism. They are reported
            // here too, so a bundle cannot look complete while its map hides a
            // gap in a side file nobody opens.
            gaps: profile.gaps.length
        },
        clauses: clauses.map((c) => ({ clause: c.clause, verdict: c.verdict, count: c.count })),
        entries,
        limits: [
            'A row proves the mechanism ran at that time; it does not prove the clause is satisfied.',
            secret
                ? 'The manifest carries an HMAC over its body (alg hmac-sha256), so an edited record or manifest fails --verify.'
                : 'No signing key was set, so this bundle proves internal consistency only. Set VANT_TOKEN_SECRET and rebuild to sign the manifest.'
        ]
    };
    if (secret) manifest.auth = { alg: 'hmac-sha256', sig: _manifestHmac(manifest, secret) };

    const manifestText = JSON.stringify(manifest, null, 2) + '\n';
    files.push({ name: 'manifest.json', data: manifestText });
    const digest = hash.sha256(manifestText);

    const archive = zip.write(files, { when: new Date(now) });

    return {
        ok: unevidenced.length === 0,
        out,
        since: since.toISOString(),
        counts: manifest.counts,
        unevidenced,
        digest,
        archive
    };
}

/**
 * Re-check a bundle: every listed entry exists with its recorded digest, no
 * unlisted entry rides along, and the manifest's HMAC matches when present (or
 * is required when a key is set).
 *
 * @param {Buffer} bytes the bundle's own bytes (the caller reads the file)
 * @param {{secret?: string}} [options]
 * @returns {{ok: boolean, problems: string[], manifest?: object, digest?: string}}
 */
function verify(bytes, options = {}) {
    const secret = typeof options.secret === 'string' ? options.secret : process.env.VANT_TOKEN_SECRET;
    const problems = [];
    let entries;
    try {
        entries = zip.readMap(bytes);
    } catch (e) {
        return { ok: false, problems: [e.code ? e.code + ': ' + e.message : String(e.message || e)] };
    }
    const manifestData = entries.get('manifest.json');
    if (!manifestData) return { ok: false, problems: ['E_CONFORMANCE_VERIFY: the bundle has no manifest.json'] };
    let manifest;
    try {
        manifest = JSON.parse(manifestData.toString('utf8'));
    } catch (e) {
        return { ok: false, problems: ['E_CONFORMANCE_VERIFY: manifest.json is not JSON'] };
    }
    if (manifest.kind !== KIND) problems.push('E_CONFORMANCE_VERIFY: manifest.kind is ' + JSON.stringify(manifest.kind) + ', not ' + KIND);
    if (!Array.isArray(manifest.entries)) problems.push('E_CONFORMANCE_VERIFY: the manifest lists no entries');

    const listed = new Set(['manifest.json']);
    for (const entry of (Array.isArray(manifest.entries) ? manifest.entries : [])) {
        if (!entry || typeof entry.name !== 'string') {
            problems.push('E_CONFORMANCE_VERIFY: a manifest entry has no name');
            continue;
        }
        listed.add(entry.name);
        const data = entries.get(entry.name);
        if (!data) {
            problems.push('E_CONFORMANCE_VERIFY: ' + entry.name + ' is listed but missing');
            continue;
        }
        if (Buffer.byteLength(data) !== entry.bytes) {
            problems.push('E_CONFORMANCE_VERIFY: ' + entry.name + ' is ' + Buffer.byteLength(data) + ' bytes, the manifest says ' + entry.bytes);
        }
        const digest = hash.sha256(data);
        if (digest !== entry.sha256) {
            problems.push('E_CONFORMANCE_VERIFY: ' + entry.name + ' fails its digest (manifest ' + String(entry.sha256).slice(0, 12) + ', file ' + digest.slice(0, 12) + ')');
        }
        if (entry.name.endsWith('.json')) {
            try {
                JSON.parse(data.toString('utf8'));
            } catch (e) {
                problems.push('E_CONFORMANCE_VERIFY: ' + entry.name + ' is not JSON');
            }
        }
    }
    for (const name of entries.keys()) {
        if (!listed.has(name)) problems.push('E_CONFORMANCE_VERIFY: ' + name + ' rides in the bundle but is not in the manifest');
    }

    const auth = manifest.auth;
    if (secret) {
        if (!auth || typeof auth.sig !== 'string') {
            problems.push('E_CONFORMANCE_HMAC: a signing key is set but the manifest carries no HMAC');
        } else {
            const body = Object.assign({}, manifest);
            delete body.auth;
            const expected = _manifestHmac(body, secret);
            if (expected !== auth.sig) problems.push('E_CONFORMANCE_HMAC: the manifest HMAC does not match (it was edited, or another key signed it)');
        }
    }

    return { ok: problems.length === 0, problems, manifest, digest: hash.sha256(manifestData) };
}

module.exports = {
    build, verify, matrix, collect, evidenceFor, parseSince,
    surfaceOf, slugOf, codesIn,
    PROFILES, CODES, KIND, SCHEMA, ROOT
};
