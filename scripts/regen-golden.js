#!/usr/bin/env node
/**
 * Golden wire-format corpus - the regeneration command (vant#649).
 *
 * WHY THIS EXISTS
 * ---------------
 * The envelope, the traveler packet, the persistent-grant record and the audit
 * ledger row are contracts: with a peer on another version, and with every
 * record already written to disk. A field that changes shape is a breaking
 * change even when the change looks additive, and the diff should appear in a
 * review, not in production.
 *
 * `tests/golden/*.json` freezes ONE canonical sample per record type, plus the
 * bytes that sample encodes to and their sha256. `tests/golden-wire.test.js`
 * re-encodes the current shape from the same input and compares BYTES.
 *
 * HOW TO CHANGE A GOLDEN (deliberately)
 * -------------------------------------
 *   node scripts/regen-golden.js --why "added payload.routing (format crew/2)"
 *
 * `--why` is REQUIRED: the reason lands in the file header, so a future reader
 * sees who changed the contract and why. Regenerating is not a way to make a
 * red test green - it is the commit that bumps the format version.
 *
 * Determinism (this file's one law): no wall clock, no random ids, no locale,
 * no key order from a Map. Two builds in one run must agree byte-for-byte or
 * this script REFUSES to write. When an encoder has no seam for a value (the
 * envelope stamps `ts: Date.now()`), the clock is frozen globally for the
 * duration of the build (see `withFrozenClock`) and the golden says so; a
 * regex scrub would hide exactly the drift this corpus exists to catch.
 *
 * Modes:
 *   (default write)  rebuild every golden, self-check determinism, write files
 *   --check          rebuild and compare to the committed files; exit 1 on drift
 *   --why "<text>"   the required reason for a write (20+ chars)
 *   --json           machine-readable summary on stdout
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const GOLDEN_DIR = path.join(ROOT, 'tests', 'golden');

// One frozen instant for every golden: 2025-12-12T00:40:00.000Z. Changing it
// rewrites every sample, so it is part of the contract, not a knob.
const CLOCK = 1765500000000;
const CLOCK_ISO = new Date(CLOCK).toISOString();

// A fixture secret. It is not, and must never be, a real key: the golden proves
// the signing CEREMONY reproduces, not that any secret is safe.
const ENVELOPE_SECRET = 'golden-fixture-secret-not-a-key';

const RECORDS = [
    {
        record: 'messaging-envelope',
        file: 'envelope.json',
        format: 'crew/1',
        encoder: 'lib/messaging.js makeEnvelope() + signEnvelope()',
        note: 'makeEnvelope stamps `ts: Date.now()` and has no `ts` option, so the build freezes the clock; the nonce is passed in opts. The HMAC rides the canonical encoder (`lib/state/canonical encodeJson`), which sorts keys.',
        build() {
            const messaging = require(path.join(ROOT, 'lib', 'messaging'));
            const sample = messaging.makeEnvelope('agenda.publish', { topic: 'golden' }, {
                from: 'station-a',
                nonce: 424242
            });
            return {
                sample,
                extra: {
                    hmac_sha256: messaging.signEnvelope(sample, ENVELOPE_SECRET),
                    envelope_version: messaging.ENVELOPE_VERSION,
                    validates: messaging.validateEnvelope(sample)
                }
            };
        }
    },
    {
        record: 'traveler-tr1',
        file: 'traveler-tr1.json',
        format: 'tr/1',
        encoder: 'lib/traveler.js mint({ now })',
        note: 'mint() takes an explicit `now` (pass 256), so the packet, its birth step and its content address are a pure function of the input. The id IS the content address: re-deriving it from the sample is the identity pin.',
        build() {
            const traveler = require(path.join(ROOT, 'lib', 'traveler'));
            const sample = traveler.mint({
                from: 'station-a',
                slots: { title: 'golden packet' },
                now: CLOCK
            });
            return {
                sample,
                extra: {
                    content_address: traveler.contentAddress(sample),
                    travel_version: traveler.TRAVEL_VERSION,
                    verifies: traveler.verify(sample)
                }
            };
        }
    },
    {
        record: 'persistent-grant-row',
        file: 'grant-row.json',
        format: 'grants/1',
        encoder: 'lib/persistent-grants.js PersistentGrants({ now }).persist()',
        note: 'The ledger is append-only JSONL at 0600. The record is what a later process replays to rebuild authority, and `now` is injectable, so the row is a pure function of the input. `line` is the exact bytes appended.',
        build() {
            const { PersistentGrants } = require(path.join(ROOT, 'lib', 'persistent-grants'));
            const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-golden-grants-'));
            try {
                const ledgerPath = path.join(tmp, 'grants.jsonl');
                const grants = new PersistentGrants({ ledgerPath, now: () => CLOCK });
                const sample = grants.persist({
                    capability: 'canWrite',
                    scope: 'golden',
                    grantor: 'owner:golden',
                    ttlMs: 3600000
                });
                const line = fs.readFileSync(ledgerPath, 'utf8');
                return { sample, extra: { line, ledger_mode: '0600' } };
            } finally {
                fs.rmSync(tmp, { recursive: true, force: true });
            }
        }
    },
    {
        record: 'audit-ledger-row',
        file: 'audit-row.json',
        format: 'audit/1.0',
        encoder: 'lib/audit.js log() (ledger .audit.json)',
        note: 'The trail is the record of what happened, so its row shape and its chain digest are a contract with history. log() stamps `new Date().toISOString()` with no seam, so the build freezes the clock in a CHILD process and writes into a throwaway brain; the row then follows the canonical digest rule (timestamp, action, data, seq, prev, hash). The child is not a convenience: the storage layer resolves its base path at load, so a ledger write has to happen before any other lib fixes a cwd.',
        build() {
            // A fresh process, cwd and VANT_BRAIN before ANY lib loads: the
            // ledger path is resolved from the brain at load time, so an
            // in-process chdir after messaging/traveler loaded resolves the
            // repo root and the VAF path wall refuses the write.
            const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-golden-audit-'));
            try {
                fs.mkdirSync(path.join(tmp, 'models', 'private', 'golden'), { recursive: true });
                const child = [
                    'const ROOT = ' + JSON.stringify(ROOT) + ';',
                    'const CLOCK = ' + CLOCK + ';',
                    'const RealDate = Date;',
                    'class Frozen extends RealDate { constructor(...a) { if (a.length === 0) super(CLOCK); else super(...a); } static now() { return CLOCK; } }',
                    'global.Date = Frozen;',
                    'const audit = require(ROOT + "/lib/audit");',
                    'const row = audit.log("golden.row", { note: "wire format", n: 1 });',
                    'const v = audit.verify();',
                    'global.Date = RealDate;',
                    'process.stdout.write("VANT_GOLDEN<<" + JSON.stringify({ sample: row, extra: { ledger_verifies: v.valid === true, entries: v.entries } }) + ">>END");'
                ].join('\n');
                const out = require('child_process').execFileSync(process.execPath, ['-e', child], {
                    cwd: tmp,
                    timeout: 60000,
                    encoding: 'utf8',
                    env: { ...process.env, VANT_BRAIN: 'golden', VANT_GATE_QUIET: '1' }
                });
                const hit = out.match(/VANT_GOLDEN<<([\s\S]*)>>END/);
                if (!hit) throw new Error('audit golden child printed no row: ' + out.slice(0, 200));
                return JSON.parse(hit[1]);
            } finally {
                fs.rmSync(tmp, { recursive: true, force: true });
            }
        }
    }
];

/**
 * Freeze the wall clock for a build. `new Date()` with no argument answers the
 * frozen instant; `new Date(x)` still formats an explicit value (the audit
 * timestamp formats itself). Restores the real Date in `finally`.
 */
function withFrozenClock(fn) {
    const RealDate = Date;
    class FrozenDate extends RealDate {
        constructor(...args) {
            if (args.length === 0) super(CLOCK);
            else super(...args);
        }
        static now() { return CLOCK; }
    }
    global.Date = FrozenDate;
    try { return fn(); } finally { global.Date = RealDate; }
}

/** The canonical bytes a sample encodes to, plus their sha256. */
function encode(sample) {
    const canonical = require(path.join(ROOT, 'lib', 'state', 'canonical'));
    const hash = require(path.join(ROOT, 'lib', 'hash'));
    // The canonical encoder returns a string with sorted keys: it is the same
    // canon the envelope HMAC and the traveler address ride.
    const bytes = canonical.encodeJson(sample);
    return { bytes, sha256: hash.sha256(bytes) };
}

/** Build every sample once, in the frozen clock. */
function buildAll() {
    return withFrozenClock(() => RECORDS.map((spec) => {
        const built = spec.build();
        const { bytes, sha256 } = encode(built.sample);
        return { spec, sample: built.sample, extra: built.extra || {}, bytes, sha256 };
    }));
}

/** The JSON body of a golden file for one built sample. */
function goldenBody(built, why) {
    return {
        record: built.spec.record,
        format: built.spec.format,
        encoder: built.spec.encoder,
        why,
        note: built.spec.note,
        clock: CLOCK,
        clock_iso: CLOCK_ISO,
        canonicalBytes: built.bytes,
        sha256: built.sha256,
        sample: built.sample,
        extra: built.extra
    };
}

/** Field-level diff: reads like a review comment, not a stack trace. */
function diffRecords(expected, actual, at = '') {
    const out = [];
    const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
    if (Array.isArray(expected) !== Array.isArray(actual)) {
        out.push(`${at || '<root>'}: shape changed (array -> ${Array.isArray(actual) ? 'array' : 'object'})`);
        return out;
    }
    if (Array.isArray(expected) || Array.isArray(actual)) {
        const e = expected || [];
        const a = actual || [];
        if (e.length !== a.length) out.push(`${at}: length ${e.length} -> ${a.length}`);
        for (let i = 0; i < Math.min(e.length, a.length); i++) {
            out.push(...diffRecords(e[i], a[i], `${at}[${i}]`));
        }
        return out;
    }
    if (isObj(expected) || isObj(actual)) {
        const e = isObj(expected) ? expected : {};
        const a = isObj(actual) ? actual : {};
        for (const k of Object.keys(e)) {
            const where = at ? `${at}.${k}` : k;
            if (!Object.prototype.hasOwnProperty.call(a, k)) { out.push(`-${where} (removed)`); continue; }
            out.push(...diffRecords(e[k], a[k], where));
        }
        for (const k of Object.keys(a)) {
            if (!Object.prototype.hasOwnProperty.call(e, k)) out.push(`+${at ? at + '.' + k : k} (added)`);
        }
        return out;
    }
    if (expected !== actual) out.push(`~${at || '<root>'}: ${JSON.stringify(expected)} -> ${JSON.stringify(actual)}`);
    return out;
}

function readGolden(file) {
    const full = path.join(GOLDEN_DIR, file);
    if (!fs.existsSync(full)) return null;
    return JSON.parse(fs.readFileSync(full, 'utf8'));
}

function main(argv) {
    const args = argv.slice(2);
    const check = args.includes('--check');
    const json = args.includes('--json');
    const whyAt = args.indexOf('--why');
    const why = whyAt > -1 ? String(args[whyAt + 1] || '') : '';

    if (!check) {
        if (why.trim().length < 20) {
            console.error('regen-golden: --why "<reason>" is required (20+ chars).');
            console.error('  A golden change is a contract change. Say what changed and why, e.g.');
            console.error('  node scripts/regen-golden.js --why "added payload.routing to crew/2"');
            process.exit(2);
        }
    }

    // Determinism gate: two builds must agree before ANY file is written. An
    // encoder that reads the wall clock or randomBytes is a finding, and this
    // script refuses to paper over it.
    const first = buildAll();
    const second = buildAll();
    const unstable = [];
    first.forEach((b, i) => {
        const a = JSON.stringify(goldenBody(b, 'x'));
        const c = JSON.stringify(goldenBody(second[i], 'x'));
        if (a !== c) unstable.push(b.spec.record);
    });
    if (unstable.length) {
        console.error('regen-golden: REFUSED - these encoders are not deterministic: ' + unstable.join(', '));
        process.exit(3);
    }

    if (check) {
        const drift = [];
        for (const built of first) {
            const committed = readGolden(built.spec.file);
            if (!committed) { drift.push(`${built.spec.file}: missing`); continue; }
            const body = goldenBody(built, committed.why || '');
            const d = diffRecords(committed.sample, body.sample, 'sample');
            if (committed.canonicalBytes !== body.canonicalBytes) d.push('~canonicalBytes: recorded bytes differ from the current encoder');
            if (committed.sha256 !== body.sha256) d.push(`~sha256: ${committed.sha256} -> ${body.sha256}`);
            if (committed.format !== body.format) d.push(`~format: ${committed.format} -> ${body.format}`);
            if (d.length) drift.push(`${built.spec.file}:\n    ` + d.join('\n    '));
        }
        if (drift.length) {
            console.error('GOLDEN WIRE FORMATS: DRIFT (' + drift.length + ' file(s))');
            for (const row of drift) console.error('  ' + row);
            console.error('  If the change is intended, regenerate with --why and bump the format version.');
            process.exit(1);
        }
        if (json) console.log(JSON.stringify({ ok: true, records: first.length }));
        else console.log('GOLDEN WIRE FORMATS: PASS (' + first.length + ' record type(s) match their committed bytes)');
        return;
    }

    fs.mkdirSync(GOLDEN_DIR, { recursive: true });
    const written = [];
    for (const built of first) {
        const body = goldenBody(built, why.trim());
        fs.writeFileSync(path.join(GOLDEN_DIR, built.spec.file), JSON.stringify(body, null, 2) + '\n');
        written.push(built.spec.file);
    }
    if (json) console.log(JSON.stringify({ ok: true, written }));
    else console.log('GOLDEN WIRE FORMATS: wrote ' + written.length + ' file(s) (' + written.join(', ') + ')');
}

module.exports = { CLOCK, CLOCK_ISO, ENVELOPE_SECRET, RECORDS, GOLDEN_DIR, withFrozenClock, buildAll, goldenBody, diffRecords, readGolden };

if (require.main === module) main(process.argv);
