#!/usr/bin/env node
/**
 * Sudo audit carry — the legacy trail must be carried ONCE, even when the
 * legacy file cannot be deleted.
 *
 * Defect (fixed in round 16): `_migrateLegacyAudit()` appended the legacy flat
 * trail (models/private/sudo/escalations.jsonl) into the active brain's trail
 * and then DELETED the legacy file. When that delete was refused (read-only
 * tree, vaf block, a peer holding it) nothing recorded that the carry had
 * happened, so the NEXT audit access carried the same rows again — one
 * duplicate row per escalation, forever. The fix empties the husk before the
 * delete attempt, so a refused delete only retries the delete.
 *
 * The migration is internal and runs on every audit access; the public read
 * `sudo.getEscalationAuditLog()` is enough to drive it. The scenario runs in a
 * child process with VANT_REPO_ROOT pointing at a scratch dir (the sudo store
 * anchors there rather than at the install tree) and a scratch VANT_BRAIN, so
 * nothing tracked is touched. The refused delete is simulated by patching
 * FileStorage.prototype.delete for the legacy path only.
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/sudo-audit-carry.test.js
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SCRATCH = path.join(ROOT, 'tmp', 'agent-sudo-carry');
const BRAIN = 'carrytest';

const LEGACY_REL = 'models/private/sudo/escalations.jsonl';
const BRAIN_REL = 'models/private/' + BRAIN + '/sudo/escalations.jsonl';

let passed = 0, failed = 0;

async function check(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e));
    }
}

function assert(cond, msg) { if (!cond) throw new Error(msg); }
function rmrf(p) { try { fs.rmSync(p, { recursive: true, force: true }); } catch (e) { /* absent */ } }

function readRows(rel) {
    const abs = path.join(SCRATCH, rel);
    if (!fs.existsSync(abs)) return null;
    return fs.readFileSync(abs, 'utf8').split('\n').filter(l => l.trim());
}

/**
 * Drive the carry twice in a child process whose sudo store is anchored at the
 * scratch dir, with the legacy delete refused. Returns the child's result plus
 * how many refusals it saw.
 */
function runChild() {
    const script = `
        const ROOT = process.argv[1];
        const Storage = require(ROOT + '/lib/storage');
        let refused = 0;
        const origDelete = Storage.FileStorage.prototype.delete;
        Storage.FileStorage.prototype.delete = function (rel) {
            if (String(rel).includes('sudo/escalations')) { refused++; return false; }
            return origDelete.call(this, rel);
        };
        const sudo = require(ROOT + '/lib/sudo');
        const first = sudo.getEscalationAuditLog();
        const second = sudo.getEscalationAuditLog();
        console.log('RESULT ' + JSON.stringify({ first: first.length, second: second.length, refused }));
    `;
    const env = Object.assign({}, process.env, {
        VANT_REPO_ROOT: SCRATCH,
        VANT_BRAIN: BRAIN,
        VANT_GATE_QUIET: '1'
    });
    delete env.VANT_SUDO_AUDIT_MAX; // never let an ambient cap mask duplicates
    const r = spawnSync(process.execPath, ['-e', script, ROOT], {
        cwd: SCRATCH,
        encoding: 'utf8',
        timeout: 120000,
        env
    });
    assert(r.status === 0, 'child failed rc=' + r.status + ': ' + String(r.stderr || '').slice(-400));
    const line = String(r.stdout || '').split('\n').find(l => l.startsWith('RESULT '));
    assert(line, 'child produced no RESULT line: ' + String(r.stdout || '').slice(-300));
    const out = JSON.parse(line.slice('RESULT '.length));
    assert(out.refused >= 1, 'the refused delete was never exercised (refused=' + out.refused + ')');
    return out;
}

async function main() {
    console.log('\n\ud83e\uddf1 SUDO AUDIT CARRY PIN\n');

    rmrf(SCRATCH);
    fs.mkdirSync(path.join(SCRATCH, 'models', 'private', 'sudo'), { recursive: true });
    fs.writeFileSync(
        path.join(SCRATCH, LEGACY_REL),
        JSON.stringify({ kind: 'legacy_a', time: 1 }) + '\n' + JSON.stringify({ kind: 'legacy_b', time: 2 }) + '\n'
    );

    const legacyBefore = readRows(LEGACY_REL);
    assert(legacyBefore && legacyBefore.length === 2, 'fixture: expected two legacy rows');

    let result = null;

    await check('the legacy trail is carried into the brain trail once', () => {
        result = runChild();
        assert(result.first === 2, 'first read carried ' + result.first + ' rows (expected 2)');
    });

    await check('a refused legacy delete does not duplicate the carry', () => {
        assert(result, 'the first read did not run');
        const rows = readRows(BRAIN_REL);
        assert(rows, 'the brain trail was never written');
        assert(rows.length === result.first,
            'the second audit access re-carried the legacy rows: ' + result.first + ' → ' +
            rows.length + ' rows (duplicated carry)');
        const kinds = rows.map(r => { try { return JSON.parse(r).kind; } catch (e) { return r; } });
        assert(new Set(kinds).size === kinds.length, 'the brain trail contains duplicate rows: ' + JSON.stringify(kinds));
    });

    await check('the legacy file is emptied, not re-carried (husk holds no rows)', () => {
        const after = readRows(LEGACY_REL);
        assert(after, 'the legacy file disappeared entirely (unexpected: the delete was refused)');
        assert(after.length === 0, 'the legacy husk still holds ' + after.length + ' row(s) — a refused delete will carry them again');
    });

    console.log('\n=== sudo audit carry: ' + passed + ' passed, ' + failed + ' failed ===');
    if (failed) process.exit(1);
}

main().catch(e => {
    console.error('sudo audit carry pin crashed: ' + (e && e.stack ? e.stack : e));
    process.exit(1);
});
