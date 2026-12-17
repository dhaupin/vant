#!/usr/bin/env node
/**
 * Nonconformity register (vant#569, ISO 27001 clauses 8.7 and 10.2).
 *
 * THE GAP this closes. A gate that refuses is an event, and today it is a
 * transient one: the process exits non-zero, the operator reads stderr, and
 * nothing durable records that a control failed, who owns the fix, what the
 * corrective action is, or that it was ever verified. Measured on this tree:
 * `node scripts/clause-registry.js --registry /tmp/nope.json` exits 2 and
 * writes 0 files. A refusal that leaves no record cannot be reviewed, counted,
 * or proven closed.
 *
 * THE SHAPE. A record is a row in a JSON register:
 *
 *   id          NC-0001, assigned in order, never reused
 *   opened      ISO timestamp
 *   source      where the nonconformity was seen (a script, a test, a report)
 *   clause      the clause it bears on (A.5.15) or 'manual'
 *   severity    minor | major | critical
 *   summary     what failed, in one sentence
 *   owner       who carries the fix (non-empty)
 *   corrective  the action (+ movedAt) - null until the corrective step
 *   evidence    the artefact that shows the action worked (non-empty to verify)
 *   status      open -> corrective -> verified -> closed
 *   closedAt    set once, by the close transition
 *
 * THE LAW, and why each refusal exists:
 *   - a record cannot skip the corrective action: closing a row that never
 *     named one is refused (E_NC_NO_CORRECTIVE). "We closed it" with no action
 *     is the exact failure ISO 10.2 is written against.
 *   - a row cannot be verified with no evidence (E_NC_EVIDENCE).
 *   - a CLOSE must cite a test (E_NC_TEST_REQUIRED). A page or a script says
 *     the action was described; a test says it was checked. A row verified
 *     with a page can be re-verified with a test, so the close is not a trap.
 *   - a closed row cannot be closed again (E_NC_CLOSED): a double close would
 *     rewrite closedAt and hide the second closure.
 *   - a transition must be a legal step (E_NC_STATE): no backwards moves, no
 *     jumping a state.
 *   - an unreadable or non-JSON register exits 2 (E_NC_STORE), because
 *     "cannot measure" is not "all clear".
 *
 * Run:
 *   node scripts/nonconformity.js list [--json] [--open]
 *   node scripts/nonconformity.js show NC-0001 [--json]
 *   node scripts/nonconformity.js open --summary "..." --owner alice \
 *        --source scripts/x.js --severity major [--clause A.5.15]
 *   node scripts/nonconformity.js corrective NC-0001 --action "..." [--owner b]
 *   node scripts/nonconformity.js verify NC-0001 --evidence tests/x.test.js
 *   node scripts/nonconformity.js close NC-0001
 *
 * The store defaults to labs/nonconformities.json. Override it with --store
 * <path> or VANT_NC_STORE, which is how the pins keep a throwaway register.
 *
 * What this is not: it is not a ticketing system, it has no mail, no assignee
 * notification and no SLA clock. The CVE clock lives in scripts/cve-clock.js.
 * This register is the durable row a reviewer reads, and nothing more.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const { atomicWriteFile } = require('../lib/primitives');

const ROOT = path.resolve(__dirname, '..');
const DEFAULT_STORE = path.join(ROOT, 'labs', 'nonconformities.json');

const SEVERITIES = ['minor', 'major', 'critical'];
const STATES = ['open', 'corrective', 'verified', 'closed'];
const NEXT = { open: 'corrective', corrective: 'verified', verified: 'closed' };

const CODES = {
    INPUT: 'E_NC_INPUT',
    ID: 'E_NC_ID',
    STATE: 'E_NC_STATE',
    NO_CORRECTIVE: 'E_NC_NO_CORRECTIVE',
    EVIDENCE: 'E_NC_EVIDENCE',
    TEST_REQUIRED: 'E_NC_TEST_REQUIRED',
    CLOSED: 'E_NC_CLOSED',
    STORE: 'E_NC_STORE'
};

class NonconformityError extends Error {
    constructor(code, message) {
        super(message);
        this.name = 'NonconformityError';
        this.code = code;
    }
}

function _fail(code, message) {
    throw new NonconformityError(code, message);
}

function storePath(opts = {}) {
    if (opts.store) return path.resolve(opts.store);
    if (process.env.VANT_NC_STORE) return path.resolve(process.env.VANT_NC_STORE);
    return DEFAULT_STORE;
}

/**
 * Read the register. A missing file is an EMPTY register (a fresh checkout has
 * nothing to record); a file that exists but cannot be parsed is a refusal,
 * because guessing past a corrupt register loses rows.
 * @returns {{version: number, records: Array<object>}}
 */
function loadStore(opts = {}) {
    const file = storePath(opts);
    let raw;
    try {
        raw = fs.readFileSync(file, 'utf8');
    } catch (e) {
        if (e.code === 'ENOENT') return { version: 1, records: [] };
        _fail(CODES.STORE, `cannot read register ${file}: ${e.code || e.message}`);
    }
    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch (e) {
        _fail(CODES.STORE, `register is not JSON (${file}): ${e.message}`);
    }
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.records)) {
        _fail(CODES.STORE, `register has no records array (${file})`);
    }
    return { version: parsed.version || 1, records: parsed.records };
}

function saveStore(store, opts = {}) {
    const file = storePath(opts);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // 0600: a register can name an internal path or a person, and it is not
    // world-readable evidence. atomic, so a crash cannot leave half a row.
    atomicWriteFile(file, JSON.stringify(store, null, 2) + '\n', { mode: 0o600 });
    return file;
}

function _nextId(records) {
    let max = 0;
    for (const r of records) {
        const m = /^NC-(\d+)$/.exec(String(r.id || ''));
        if (m) max = Math.max(max, Number(m[1]));
    }
    return 'NC-' + String(max + 1).padStart(4, '0');
}

function _now() {
    return new Date().toISOString();
}

function _requireText(value, field) {
    if (typeof value !== 'string' || !value.trim()) {
        _fail(CODES.INPUT, `${field} is required and must be a non-empty string`);
    }
    return value.trim();
}

/** Append a new record and persist. */
function open(fields, opts = {}) {
    const store = loadStore(opts);
    const severity = String(fields.severity || 'minor');
    if (!SEVERITIES.includes(severity)) {
        _fail(CODES.INPUT, `unknown severity '${severity}' (one of ${SEVERITIES.join(', ')})`);
    }
    const record = {
        id: _nextId(store.records),
        opened: _now(),
        source: _requireText(fields.source || 'manual', 'source'),
        clause: fields.clause ? _requireText(fields.clause, 'clause') : 'manual',
        severity,
        summary: _requireText(fields.summary, 'summary'),
        owner: _requireText(fields.owner, 'owner'),
        // Optional typed code: a seam that opens a row automatically records
        // the refusal it answered (e.g. E_EVIDENCE_BUNDLE_STRICT).
        code: fields.code ? _requireText(fields.code, 'code') : null,
        corrective: null,
        evidence: [],
        status: 'open',
        closedAt: null
    };
    store.records.push(record);
    saveStore(store, opts);
    return record;
}

function find(records, id) {
    const wanted = String(id || '').trim();
    if (!wanted) _fail(CODES.ID, 'an id is required');
    const row = records.find((r) => r.id === wanted);
    if (!row) _fail(CODES.ID, `no record '${wanted}'`);
    return row;
}

function _assertNotClosed(row) {
    if (row.status === 'closed') {
        _fail(CODES.CLOSED, `${row.id} is already closed (${row.closedAt}); a second close would rewrite the first`);
    }
}

/** Move open -> corrective, with the action named. */
function corrective(id, fields = {}, opts = {}) {
    const store = loadStore(opts);
    const row = find(store.records, id);
    _assertNotClosed(row);
    if (row.status !== 'open') {
        _fail(CODES.STATE, `${row.id} is '${row.status}', not 'open'; the next step is ${NEXT[row.status] || 'none'}`);
    }
    const action = _requireText(fields.action, 'action');
    row.corrective = { action, movedAt: _now() };
    if (fields.owner) row.owner = _requireText(fields.owner, 'owner');
    row.status = 'corrective';
    saveStore(store, opts);
    return row;
}

/**
 * Move corrective -> verified, with the evidence named.
 * A row already 'verified' may be verified AGAIN with better evidence: close
 * requires a test, so a row verified with a page must be able to replace it.
 * The state does not move backwards; only the evidence list changes.
 */
function verify(id, fields = {}, opts = {}) {
    const store = loadStore(opts);
    const row = find(store.records, id);
    _assertNotClosed(row);
    if (row.status !== 'corrective' && row.status !== 'verified') {
        _fail(CODES.STATE, `${row.id} is '${row.status}', not 'corrective'; the next step is ${NEXT[row.status] || 'none'}`);
    }
    const evidence = fields.evidence;
    const list = Array.isArray(evidence) ? evidence : [evidence];
    if (!list.length || list.some((e) => typeof e !== 'string' || !e.trim())) {
        _fail(CODES.EVIDENCE, 'verify needs at least one evidence artefact (a test, a script, a page)');
    }
    row.evidence = list.map((e) => e.trim());
    row.status = 'verified';
    saveStore(store, opts);
    return row;
}

/** A cited artefact is a runnable test when it names a `*.test.js` file. */
function _isTestEvidence(value) {
    const text = String(value || '').trim();
    return /\.test\.js$/.test(text) || /(^|\/)tests?\//.test(text) && /\.js$/.test(text);
}

/** Move verified -> closed. A row with no corrective action NEVER closes. */
function close(id, opts = {}) {
    const store = loadStore(opts);
    const row = find(store.records, id);
    _assertNotClosed(row);
    if (!row.corrective || !row.corrective.action) {
        _fail(CODES.NO_CORRECTIVE, `${row.id} has no corrective action; ISO 10.2 closing requires one`);
    }
    if (!row.evidence || row.evidence.length === 0) {
        _fail(CODES.EVIDENCE, `${row.id} has no evidence; verify it before you close it`);
    }
    // The acceptance line is "Closing requires a cited test". A page records
    // the intent; a test records that the fix was checked. Re-verify the row
    // with a test if it was verified with a page.
    if (!row.evidence.some(_isTestEvidence)) {
        _fail(CODES.TEST_REQUIRED, `${row.id} cites no test (*.test.js); re-verify it with the test that proves the fix`);
    }
    if (row.status !== 'verified') {
        _fail(CODES.STATE, `${row.id} is '${row.status}', not 'verified'; the next step is ${NEXT[row.status] || 'none'}`);
    }
    row.status = 'closed';
    row.closedAt = _now();
    saveStore(store, opts);
    return row;
}

function counts(records) {
    const out = { total: records.length, open: 0, corrective: 0, verified: 0, closed: 0 };
    for (const r of records) {
        if (Object.prototype.hasOwnProperty.call(out, r.status)) out[r.status]++;
    }
    return out;
}

/* ------------------------------------------------------------------ CLI */

function parseArgs(argv) {
    const out = { _: [], flags: {} };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a.startsWith('--')) {
            const key = a.slice(2);
            const val = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
            out.flags[key] = val;
        } else {
            out._.push(a);
        }
    }
    return out;
}

function usage() {
    return [
        'usage: node scripts/nonconformity.js <command> [options]',
        '',
        '  list [--json] [--open]     every record, or only the ones not closed',
        '  show <id> [--json]         one record',
        '  open --summary S --owner O [--source P] [--clause C] [--code E_X] [--severity minor|major|critical]',
        '  corrective <id> --action A [--owner O]',
        '  verify <id> --evidence E   (repeat --evidence for more)',
        '  close <id>',
        '',
        '  --store <path>             another register (default labs/nonconformities.json)'
    ].join('\n');
}

function _print(rows, flags) {
    if (flags.json) {
        process.stdout.write(JSON.stringify(rows, null, 2) + '\n');
        return;
    }
    if (rows.length === 0) {
        process.stdout.write('no records\n');
        return;
    }
    for (const r of rows) {
        process.stdout.write(
            [r.id, r.status.padEnd(10), r.severity.padEnd(8), r.owner.padEnd(12), r.summary].join('  ') + '\n'
        );
    }
}

function main(argv) {
    const args = parseArgs(argv);
    const cmd = args._[0];
    const opts = args.flags.store ? { store: args.flags.store } : {};
    const flags = args.flags;

    try {
        if (!cmd || cmd === 'help' || cmd === '--help') {
            process.stdout.write(usage() + '\n');
            return 0;
        }
        if (cmd === 'list') {
            const store = loadStore(opts);
            const rows = flags.open ? store.records.filter((r) => r.status !== 'closed') : store.records;
            if (flags.json) {
                process.stdout.write(JSON.stringify({ counts: counts(store.records), records: rows }, null, 2) + '\n');
            } else {
                const c = counts(store.records);
                process.stdout.write(
                    `${c.total} record(s): ${c.open} open, ${c.corrective} corrective, ${c.verified} verified, ${c.closed} closed\n`
                );
                _print(rows, flags);
            }
            return 0;
        }
        if (cmd === 'show') {
            const store = loadStore(opts);
            const row = find(store.records, args._[1] || flags.id);
            if (flags.json) process.stdout.write(JSON.stringify(row, null, 2) + '\n');
            else process.stdout.write(JSON.stringify(row, null, 2) + '\n');
            return 0;
        }
        if (cmd === 'open') {
            const row = open({
                summary: flags.summary,
                owner: flags.owner,
                source: flags.source,
                clause: flags.clause,
                code: flags.code,
                severity: flags.severity
            }, opts);
            process.stdout.write(`${row.id} ${row.status} ${row.severity} ${row.summary}\n`);
            return 0;
        }
        if (cmd === 'corrective') {
            const row = corrective(args._[1] || flags.id, { action: flags.action, owner: flags.owner }, opts);
            process.stdout.write(`${row.id} ${row.status}\n`);
            return 0;
        }
        if (cmd === 'verify') {
            const evidence = [].concat(flags.evidence || []);
            if (!evidence.length) _fail(CODES.EVIDENCE, 'verify needs --evidence <path>');
            const row = verify(args._[1] || flags.id, { evidence }, opts);
            process.stdout.write(`${row.id} ${row.status} ${row.evidence.join(', ')}\n`);
            return 0;
        }
        if (cmd === 'close') {
            const row = close(args._[1] || flags.id, opts);
            process.stdout.write(`${row.id} ${row.status} ${row.closedAt}\n`);
            return 0;
        }
        process.stderr.write(`unknown command '${cmd}'\n\n${usage()}\n`);
        return 1;
    } catch (e) {
        if (e instanceof NonconformityError) {
            process.stderr.write(`${e.code}: ${e.message}\n`);
            return e.code === CODES.STORE ? 2 : 1;
        }
        process.stderr.write(`E_NC_INTERNAL: ${e && e.message ? e.message : e}\n`);
        return 2;
    }
}

module.exports = {
    loadStore, saveStore, open, corrective, verify, close, find, counts,
    storePath, CODES, STATES, SEVERITIES, DEFAULT_STORE
};

if (require.main === module) {
    process.exitCode = main(process.argv.slice(2));
}
