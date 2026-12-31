#!/usr/bin/env node
/**
 * Round 434 - the tamper door: `vant audit tamper-status [--json] [--ack] [--by NAME]`.
 *
 * Three remedies in `lib/doctor-security.js` (the suspect / tampered /
 * rotate-the-anchor-secret rows) tell the operator to run
 * `vant audit tamper-status`. Nothing implemented it: `lib/audit.js` kept the
 * journal (`.audit-tamper.json`) and its reader (`tamperStatus()` /
 * `acknowledgeTamper()`), and no bin and no MCP tool called either one, so the
 * advice dead-ended in the one scenario it exists for - a torn or rewritten
 * trail. The verb and the `vant_audit_tamper` tool now exist.
 *
 * Pins:
 *   S1  a clean journal reads clean and exits 0 (CONTROL: no false alarm)
 *   S2  the same answer in --json is parseable on stdout alone
 *   S3  a torn trail exits 1 and names the tear plus the acknowledge command -
 *       with NO prior ledger read, so the command's own read is what detects it
 *   S4  --json carries tampered:true with the record's facts, still exit 1
 *   S5  --ack exits 0, records the acknowledgement, and the read goes back to
 *       clean while the tear stays counted (the evidence is not erased)
 *   S6  an unknown word is refused with exit 2 and the accepted set named
 *   S7  an unknown flag on the verb is refused the same way
 *   S8  every `vant audit ...` command a doctor remedy names is accepted by the
 *       CLI (the sentence that used to dead-end now runs)
 *   S9  the MCP door exposes the same pair, and the tool is write-class
 *   S10 the control that `vant audit --help` still exits 0 and lists the verb
 *
 * Discriminating: S3/S4/S5/S7/S9 fail on the pre-fix tree (the verb does not
 * exist: `Unknown argument(s): tamper-status`, exit 2). S1/S2/S10 are the
 * controls that the new door did not break the report generator or the help.
 *
 * Run: node tests/audit-tamper-status.test.js
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SCRATCH = require('./scratch-brain').scratchBrain('r1281tamper' + Date.now().toString(36));

let passed = 0;
let failed = 0;

// Async-capable runner: an `async` body must be awaited, or a rejected pin is
// a promise the try/catch never sees and the suite reports a false pass.
async function test(name, fn) {
    try {
        const err = await fn();
        if (err) throw err;
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e));
    }
}
function assert(cond, msg) { if (!cond) throw new Error(msg); }

function brainDir() { return path.join(ROOT, 'models', 'private', SCRATCH); }
function ledgerPath() { return path.join(brainDir(), '.audit.json'); }
function journalPath() { return path.join(brainDir(), '.audit-tamper.json'); }

function auditCli(argv) {
    const r = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'audit.js'), ...argv], {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: 60000,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, VANT_GATE_QUIET: '1', VANT_BRAIN_QUIET: '1' }
    });
    return { code: r.status, out: r.stdout || '', err: r.stderr || '' };
}

function entry(n) {
    return {
        timestamp: '2026-12-31T0' + n + ':00:00.000Z',
        action: 'state:persist',
        data: { n },
        hash: 'a'.repeat(60) + n
    };
}

/** Two whole rows, then a third cut mid-string (the round-54 fixture shape). */
function tornLedger() {
    return '{\n  "version": "1.0",\n  "entries": [\n    ' +
        JSON.stringify(entry(1), null, 2).split('\n').join('\n    ') + ',\n    ' +
        JSON.stringify(entry(2), null, 2).split('\n').join('\n    ') + ',\n    {\n      "timestamp": "2026-12-31T03:0';
}

function resetBrain() {
    fs.rmSync(brainDir(), { recursive: true, force: true });
    fs.mkdirSync(brainDir(), { recursive: true });
}

// The audit module resolves its ledger per call, so requiring it after the
// scratch brain is pinned is enough.
const audit = require('../lib/audit');

async function main() {
    // ------------------------------------------------------------- clean journal ---

    await test('S1 a clean journal reads clean and exits 0', () => {
        resetBrain();
        const r = auditCli(['tamper-status']);
        assert(r.code === 0, 'expected exit 0, got ' + r.code + ' (' + (r.out + r.err).trim() + ')');
        assert(/tamper journal: clean/i.test(r.out), 'the read did not say clean: ' + r.out.trim());
        assert(/0 tear\(s\) recorded/.test(r.out), 'the read did not count the tears: ' + r.out.trim());
    });

    await test('S2 --json is parseable on stdout alone', () => {
        const r = auditCli(['tamper-status', '--json']);
        assert(r.code === 0, 'expected exit 0, got ' + r.code);
        let doc;
        try { doc = JSON.parse(r.out); } catch (e) { throw new Error('stdout was not JSON: ' + r.out.slice(0, 200)); }
        assert(doc.tampered === false, 'a clean journal answered tampered=' + doc.tampered);
        assert(doc.journal === '.audit-tamper.json', 'the answer does not name the journal: ' + doc.journal);
    });

    // ------------------------------------------------------------- a torn trail ---

    await test('S3 a torn trail exits 1 and names the acknowledge command', () => {
        resetBrain();
        fs.writeFileSync(ledgerPath(), tornLedger());
        // No pre-read: the CLI itself must DETECT the tear. The salvage and the
        // journal write live in getLedger(), so a pin that reads the ledger first
        // proved the reader and left the door answering "clean" (exit 0).
        assert(!fs.existsSync(journalPath()), 'the fixture already carries a journal, so this grades nothing');

        const r = auditCli(['tamper-status']);
        assert(r.code === 1, 'a torn trail must exit 1, got ' + r.code + ' (' + (r.out + r.err).trim() + ')');
        assert(/TAMPERED/.test(r.out), 'the read did not name the tear: ' + r.out.trim());
        assert(/--ack/.test(r.out), 'the read does not name the acknowledge command: ' + r.out.trim());
        assert(/salvaged entries: 2/.test(r.out), 'the read does not carry the salvage count: ' + r.out.trim());
    });

    await test('S4 --json carries the record facts and still exits 1', () => {
        const r = auditCli(['tamper-status', '--json']);
        assert(r.code === 1, 'expected exit 1, got ' + r.code);
        const doc = JSON.parse(r.out);
        assert(doc.tampered === true, 'json did not report the tear: ' + JSON.stringify(doc).slice(0, 200));
        assert(typeof doc.at === 'string' && doc.at.length > 10, 'no timestamp on the tear');
        assert(doc.salvagedEntries === 2, 'salvagedEntries=' + doc.salvagedEntries);
        assert(doc.count === 1, 'count=' + doc.count);
    });

    await test('S5 --ack records the acknowledgement, and the tear stays counted', () => {
        const ack = auditCli(['tamper-status', '--ack', '--by', 'pin-runner']);
        assert(ack.code === 0, 'ack must exit 0, got ' + ack.code + ' (' + (ack.out + ack.err).trim() + ')');
        assert(/Acknowledged/.test(ack.out), 'ack did not confirm: ' + ack.out.trim());

        const journal = JSON.parse(fs.readFileSync(journalPath(), 'utf8'));
        assert(journal.records.length === 2, 'journal holds ' + journal.records.length + ' record(s), expected tamper + ack');
        const last = journal.records[journal.records.length - 1];
        assert(last.kind === 'ack', 'last record kind is ' + last.kind);
        assert(last.by === 'pin-runner', 'the acknowledgement does not name the acknowledger: ' + last.by);
        assert(typeof last.prev === 'string' && last.prev.length === 64, 'the ack is not chained to the tear');

        const after = auditCli(['tamper-status']);
        assert(after.code === 0, 'an acknowledged tear must read clean, got exit ' + after.code);
        assert(/clean/.test(after.out), 'the read after ack is not clean: ' + after.out.trim());
        assert(/1 tear\(s\) recorded/.test(after.out), 'the acknowledged tear was erased from the count: ' + after.out.trim());
    });

    // ------------------------------------------------------------------ refusals ---

    await test('S6 an unknown word is refused, exit 2, and the accepted set is named', () => {
        const r = auditCli(['frobnicate']);
        assert(r.code === 2, 'expected exit 2, got ' + r.code);
        assert(/Unknown argument\(s\): frobnicate/.test(r.err), 'the refusal did not name the word: ' + r.err.trim());
        assert(/tamper-status/.test(r.err), 'the refusal does not name the tamper-status verb: ' + r.err.trim());
        assert(/--out/.test(r.err), 'the refusal does not name the report flags: ' + r.err.trim());
    });

    await test('S7 an unknown flag on the verb is refused the same way', () => {
        const r = auditCli(['tamper-status', '--bogus']);
        assert(r.code === 2, 'expected exit 2, got ' + r.code);
        assert(/Unknown argument\(s\): --bogus/.test(r.err), 'the refusal did not name the flag: ' + r.err.trim());
        assert(/Usage: vant audit tamper-status/.test(r.err), 'the refusal does not print the verb usage: ' + r.err.trim());
    });

    // -------------------------------------------------- the doctor's sentences ---

    await test('S8 every `vant audit ...` a doctor remedy names is accepted by the CLI', () => {
        const src = fs.readFileSync(path.join(ROOT, 'lib', 'doctor-security.js'), 'utf8');
        const named = new Set();
        for (const m of src.matchAll(/`(vant audit[^`]*)`/g)) named.add(m[1].trim());
        assert(named.size > 0, 'no `vant audit ...` remedy found - did the file move?');

        for (const cmd of named) {
            const argv = cmd.split(/\s+/).slice(2).filter((a) => !a.startsWith('--'));
            assert(argv.length > 0, 'a remedy names a bare `vant audit`: ' + cmd);
            const r = auditCli(argv);
            assert(!/Unknown argument\(s\)/.test(r.err), 'the remedy `' + cmd + '` is refused: ' + r.err.trim());
            assert(r.code === 0 || r.code === 1, '`' + cmd + '` answered exit ' + r.code + ': ' + (r.out + r.err).trim());
        }
    });

    // ------------------------------------------------------------------- the door ---

    await await test('S9 the MCP door answers the same pair, and the tool is write-class', async () => {
        const mcp = require('../lib/mcp');
        assert(typeof mcp.execute === 'function', 'mcp.execute is missing');
        assert(mcp._isMcpWriteMethod('vant_audit_tamper') === true,
            'vant_audit_tamper must be write-class (the acknowledge half writes evidence)');

        resetBrain();
        const read = await mcp.execute('vant_audit_tamper', {});
        assert(read && read.tampered === false, 'the door did not answer the journal: ' + JSON.stringify(read).slice(0, 200));

        const nothing = await mcp.execute('vant_audit_tamper', { ack: true });
        assert(nothing && nothing.acknowledged === false && nothing.reason === 'nothing-to-acknowledge',
            'the ack half is not wired to acknowledgeTamper(): ' + JSON.stringify(nothing).slice(0, 200));
    });

    await test('S10 `vant audit --help` still exits 0 and lists the verb', () => {
        const r = auditCli(['--help']);
        assert(r.code === 0, 'help must exit 0, got ' + r.code);
        assert(/tamper-status/.test(r.out), 'the help does not list the verb: ' + r.out.trim().slice(0, 200));
    });

}

// --------------------------------------------------------------------- summary ---

main().then(() => {
    fs.rmSync(brainDir(), { recursive: true, force: true });
    console.log('\n=== audit-tamper-status: ' + passed + ' passed, ' + failed + ' failed ===');
    process.exit(failed ? 1 : 0);
}).catch((e) => {
    console.error('SUITE ERROR: ' + (e && e.stack ? e.stack : e));
    process.exit(1);
});
