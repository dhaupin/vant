/**
 * AUDIT ROUND 58 - the state file that read as a fresh install
 *
 * `lib/storage/state.js` loaded through `readJson(...) || defaults`, and
 * readJson swallowed parse/permission errors into null. A torn
 * `models/private/<brain>/.state.json` therefore read exactly like a fresh
 * install: `get()` answered undefined for keys that were on disk, and the next
 * `set()` wrote an empty snapshot over the only copy (no evidence, no refusal).
 * Reachable through `brain.setMode` -> `_saveState`, so a torn file silently
 * lost `current.mode` on the next `vant mode` or transform `mode` restore.
 *
 * Law pinned here: corruption is NOT absence. A torn file answers a corrupt
 * verdict, keeps its bytes as `.corrupt-<ts>` evidence, and refuses writes;
 * a genuinely absent file still means defaults (control).
 *
 * Run: node tests/audit-round58-statefile.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const { StateStorage } = require(path.join(ROOT, 'lib', 'storage', 'state'));

let passed = 0;
let failed = 0;
const failures = [];

async function check(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        failures.push(name + ': ' + (e && e.message ? e.message : e));
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e));
    }
}

function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }

function fresh() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-r58-state-'));
    return {
        dir,
        privatePath: path.join(dir, '.state.json'),
        publicPath: path.join(dir, 'public', '.state.json'),
        make() {
            return new StateStorage({ privatePath: this.privatePath, publicPath: this.publicPath });
        }
    };
}

function evidenceFiles(dir) {
    try { return fs.readdirSync(dir).filter((f) => f.includes('.state.json.corrupt-')); } catch (e) { return []; }
}

(async () => {
    console.log('\n\ud83d\uddc3  AUDIT ROUND 58 (STATE FILE TRUTH)\n');

    await check('S1 a torn state file is named corrupt, not read as empty', async () => {
        const t = fresh();
        const torn = '{"version":1,"static":{"keep":"me"}';
        fs.writeFileSync(t.privatePath, torn);
        const s = t.make();

        const status = typeof s.getStatus === 'function' ? s.getStatus() : null;
        assert(status, 'no status accessor: a torn file cannot be told from an absent one');
        assert(status.corrupt === true && status.state === 'corrupt',
            'torn file was not reported corrupt: ' + JSON.stringify(status));
        assert(status.code === 'E_STATE_CORRUPT', 'no typed code on the corrupt verdict: ' + JSON.stringify(status));
        assert(s.get('keep') === undefined, 'a torn file still answered a value it cannot have read');
        // The refusal must be by name, never a silent empty snapshot.
        assert(s.get('keep') !== 'me' || status.corrupt === true, 'unreachable');
    });

    await check('S2 the torn bytes are preserved as evidence and writes refuse', async () => {
        const t = fresh();
        const torn = '{"version":1,"static":{"keep":"me"}';
        fs.writeFileSync(t.privatePath, torn);
        const s = t.make();

        let threw = null;
        try { s.set('newkey', 1); } catch (e) { threw = e; }
        assert(threw, 'set() accepted a write over a torn state file');
        assert(threw.code === 'E_STATE_CORRUPT', 'the refusal did not carry E_STATE_CORRUPT: ' + threw.code);
        assert(fs.readFileSync(t.privatePath, 'utf8') === torn, 'the torn bytes were modified by the refused write');

        const evidence = evidenceFiles(t.dir);
        assert(evidence.length === 1, 'no single .corrupt evidence copy was kept: ' + JSON.stringify(evidence));
        assert(fs.readFileSync(path.join(t.dir, evidence[0]), 'utf8') === torn,
            'the evidence copy does not hold the torn bytes');

        // Repeated status reads must not spray evidence files.
        s.getStatus(); s.getStatus();
        assert(evidenceFiles(t.dir).length === 1, 'each status read created another evidence copy');
    });

    await check('S3 a state file torn AFTER construction is still refused (no stale snapshot)', async () => {
        const t = fresh();
        fs.writeFileSync(t.privatePath, JSON.stringify({ version: 1, static: {}, current: { mode: 'dual' }, temp: {} }));
        const s = t.make();
        assert(s.get('mode') === 'dual', 'a valid file did not read');
        fs.writeFileSync(t.privatePath, '{"current":{"mode":"du');
        let threw = null;
        try { s.setCurrent('mode', 'public'); } catch (e) { threw = e; }
        assert(threw && threw.code === 'E_STATE_CORRUPT',
            'a file torn after construction was still written over: ' + (threw && threw.code));
        assert(s.isCorrupt() === true, 'isCorrupt() did not notice the tear');
    });

    await check('S4 an absent file still means defaults and writes land (control)', async () => {
        const t = fresh();
        const s = t.make();
        assert(s.get('anything') === undefined, 'a fresh store invented a value');
        // Control: holds with or without the new verdict accessor.
        if (typeof s.getStatus === 'function') {
            assert(s.getStatus().state === 'absent', 'a fresh store did not report absent: ' + JSON.stringify(s.getStatus()));
        }
        assert(s.set('mode', 'dual') === true, 'a fresh store refused its first write');
        assert(s.get('mode') === 'dual', 'the first write did not read back');
        assert(JSON.parse(fs.readFileSync(t.privatePath, 'utf8')).current.mode === 'dual',
            'the first write did not reach disk');
    });

    await check('S5 a valid file round-trips and static survives (control)', async () => {
        const t = fresh();
        fs.mkdirSync(path.join(t.dir, 'public'), { recursive: true });
        fs.writeFileSync(t.publicPath, JSON.stringify({ version: 1, static: { fromPublic: true }, current: { mode: 'public' }, temp: {} }));
        const s = t.make();
        assert(s.getStatic('fromPublic') === true, 'the public-layer fallback did not read');
        s.setStatic('added', 1);
        const again = t.make();
        assert(again.getStatic('added') === 1, 'a private write did not round-trip');
        assert(again.get('mode') === 'public', 'the public fallback broke once private existed');
        if (typeof again.getStatus === 'function') {
            assert(again.getStatus().state === 'ok', 'a valid store did not report ok');
        }
    });

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})();
