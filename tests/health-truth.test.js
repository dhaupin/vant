#!/usr/bin/env node
/**
 * HEALTH-TRUTH PINS (health lane, 2026-12-04)
 *
 * The health surface calls itself the one verdict, and for the VERDICT that is
 * true: `lib/health-verdict.js` owns the status->exit mapping and both
 * `vant health` and `--json` read it. What this suite pins is the layer
 * underneath - whether the ROWS that verdict is handed are honest.
 *
 *   H1  the listen callback ran `audit.info(...)` with no `audit` binding in
 *       lib/health.js, so every successful bind threw a ReferenceError inside
 *       the callback and `start()` never settled. Pinned with a stubbed
 *       express (the real one is not a dependency), which also proves the
 *       door answers rather than crashes.
 *   H2  a probe that CANNOT RUN used to push no row at all: on a node without
 *       fs.statfsSync the disk check simply vanished, so the readiness
 *       aggregate had one fewer fact and nothing said so.
 *   H3  an unreadable brain counted as an EMPTY one (`_countFiles` returned a
 *       bare 0 on any read error), so a broken pointer read as "not
 *       initialized" - and on the unpinned path it could be papered over by
 *       the public-template overlay.
 *   H4  the human surface drew the layered-template sentence twice (row.detail
 *       above, data.layered below): one fact, two lines.
 *   H5  a row whose id the section table does not name was counted in the
 *       verdict and named in the summary but never DRAWN, so a failing tree
 *       could print a total with no line explaining one of the checks.
 *
 * Every pin fails on the reverted source (verified by `git checkout --` with cp
 * backups, never `git stash`) and the last two tests are controls that a
 * healthy report still reads healthy.
 *
 * Run: node tests/health-truth.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const LIB = path.join(ROOT, 'lib');
const { runNode, spawnCollect } = require('./_child');

let passed = 0;
let failed = 0;
async function test(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        console.log('  \u2717 ' + name + ': ' + e.message);
    }
}

/** A clean child env: no ambient brain, no gate noise. */
function childEnv(extra = {}) {
    const env = { ...process.env, VANT_GATE_QUIET: '1', ...extra };
    delete env.VANT_BRAIN;
    delete env.VANT_BRAIN_SOURCE;
    return env;
}

/** A stubbed `express`: an app whose listen() answers synchronously. */
function fakeExpressModule() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-health-express-'));
    const mod = path.join(dir, 'node_modules', 'express');
    fs.mkdirSync(mod, { recursive: true });
    fs.writeFileSync(path.join(mod, 'package.json'), JSON.stringify({ name: 'express', version: '0.0.0-stub', main: 'index.js' }));
    fs.writeFileSync(path.join(mod, 'index.js'), [
        'module.exports = function () {',
        '  return {',
        '    disable() {},',
        '    get() {},',
        '    listen(port, bind, cb) {',
        '      const s = { close(fn) { if (fn) fn(); }, on() {} };',
        '      if (typeof cb === "function") cb();',
        '      return s;',
        '    },',
        '  };',
        '};',
        '',
    ].join('\n'));
    return { dir, modules: path.join(dir, 'node_modules') };
}

(async () => {
    console.log('health-truth');

    await test('H1: start() settles instead of throwing on its own audit line', async () => {
        const fake = fakeExpressModule();
        try {
            const out = await runNode(
                "const h = require(" + JSON.stringify(path.join(LIB, 'health')) + ");\n" +
                "h.start(45911).then(() => console.log('RESOLVED'), (e) => console.log('REJECTED:' + e.message));",
                { env: childEnv({ NODE_PATH: fake.modules }), timeoutMs: 20000 }
            );
            assert(/RESOLVED/.test(out), 'start() must resolve on a successful bind, got: ' + out.trim().slice(0, 200));
            assert(!/REJECTED/.test(out), 'start() rejected: ' + out.trim().slice(0, 200));
        } finally {
            fs.rmSync(fake.dir, { recursive: true, force: true });
        }
    });

    await test('H2: a probe that cannot run still reports a row', async () => {
        const out = await runNode([
            "const net = require.resolve(" + JSON.stringify(path.join(LIB, 'network')) + ");",
            "require.cache[net] = { id: net, filename: net, loaded: true, exports: { fetchJson: async () => ({}) } };",
            "const fs = require('fs');",
            "fs.statfsSync = undefined;", // the pre-18.15 shape: the probe cannot measure
            "const health = require(" + JSON.stringify(path.join(LIB, 'health')) + ");",
            "health.runChecks().then((rows) => console.log(rows.map((r) => r.name + ':' + r.status).join(',')));",
        ].join('\n'), { env: childEnv(), timeoutMs: 25000 });
        assert(/disk:warn/.test(out), 'an unmeasurable disk must be a named warn row, got: ' + out.trim());
        assert(/storage:/.test(out), 'the storage probe must always report a row, got: ' + out.trim());
    });

    await test('H3: an unreadable brain is not an empty brain', async () => {
        // A NEUTRAL fixture prefix on purpose: the pre-fix detail quotes the
        // path, so a tmpdir named '...unreadable...' would make the wording
        // assertion pass on the bug (the first cut of this pin did exactly
        // that). The assertion is on the report's own data field instead.
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-hx-'));
        const notADir = path.join(dir, 'brain-pointer');
        fs.writeFileSync(notADir, 'not a directory');
        try {
            const out = await runNode(
                "const report = require(" + JSON.stringify(path.join(LIB, 'health-report')) + ");\n" +
                "const r = report.collect({ brainPath: " + JSON.stringify(notADir) + " });\n" +
                "const row = r.checks.find((c) => c.id === 'brain');\n" +
                "console.log(JSON.stringify({ status: row.status, detail: row.detail, unreadable: row.data && row.data.unreadable }));",
                { env: childEnv(), timeoutMs: 25000 }
            );
            const row = JSON.parse(out.trim().split('\n').pop());
            assert.strictEqual(row.status, 'fail', 'a broken brain pointer must fail: ' + JSON.stringify(row));
            assert(typeof row.unreadable === 'string' && row.unreadable.length > 0,
                'the report must carry the read error on the row (data.unreadable), got: ' + JSON.stringify(row));
            assert(/unreadable/i.test(row.detail), 'and the detail must say so, got: ' + row.detail);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    await test('H4: the layered-template sentence is drawn once, not twice', () => {
        const { render } = require(path.join(LIB, 'health-human'));
        const report = {
            brainPath: '/private/vant',
            brainSource: 'models/state.json',
            brainPinned: false,
            checks: [{
                id: 'brain',
                status: 'ok',
                detail: 'Starter content layered from public template /public/vant',
                data: { path: '/private/vant', layered: '/public/vant', markers: false },
            }],
        };
        const { text } = render(report);
        const hits = (text.match(/Starter content layered from public template/g) || []).length;
        assert.strictEqual(hits, 1, 'the layered fact must draw exactly once, saw ' + hits + ':\n' + text);
        assert(!/No template markers/.test(text), 'a layered brain must not also warn about missing markers:\n' + text);
    });

    await test('H5: a row the section table does not name is still drawn', () => {
        const { render } = require(path.join(LIB, 'health-human'));
        const report = {
            brainPath: '/private/vant',
            brainSource: 'models/state.json',
            checks: [
                { id: 'brain', status: 'ok', detail: 'Brain exists at /private/vant', data: { path: '/private/vant', markers: true } },
                { id: 'widget', status: 'fail', detail: 'widget broke' },
            ],
        };
        const { text, verdict } = render(report);
        assert.strictEqual(verdict.status, 'fail', 'control: the extra row is a fail');
        assert(/widget/.test(text), 'every counted row must appear in the human surface:\n' + text);
        assert(/Additional checks:/.test(text), 'uncatalogued rows must be introduced by name:\n' + text);
    });

    await test('H6: a failing tree is not quietly repaired by the first-run anchor', async () => {
        // The anchor is a write. It used to fire on any unanchored tree,
        // INCLUDING one failing its own brain/dirs checks: it created
        // models/private/<brain>/, so the next --json answered ok/0 for a tree
        // the human run had just called FAIL. Same cwd, both surfaces.
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-hx-cwd-'));
        const bin = path.join(ROOT, 'bin', 'health.js');
        try {
            // spawnCollect REJECTS on a non-zero exit; a failing healthcheck is
            // exactly the expected outcome here, so both runs are captured.
            const runCapture = async (argv) => {
                try {
                    return await spawnCollect(process.execPath, argv, { cwd: dir, env: childEnv(), timeoutMs: 30000, label: 'health' });
                } catch (e) {
                    return { code: e.code, stdout: String(e.stdout || ''), stderr: String(e.stderr || '') };
                }
            };
            const human = await runCapture([bin]);
            if (human.code !== 1) throw new Error('control: a bare cwd must FAIL, got exit ' + human.code + ': ' + human.stdout.slice(-160));
            const minted = fs.existsSync(path.join(dir, 'models', 'private', 'vant'));
            assert.strictEqual(minted, false, 'the human run minted models/private/vant on a failing tree');
            const json = await runCapture([bin, '--json']);
            const report = JSON.parse(json.stdout.trim() || '{}');
            assert.strictEqual(report.status, 'fail', 'the machine surface must keep saying FAIL: ' + JSON.stringify(report.checks.map((c) => c.id + ':' + c.status)));
            assert.strictEqual(report.exitCode, 1, 'and its exit contract must agree');
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    await test('C1: a healthy report still reads healthy', () => {
        const { render } = require(path.join(LIB, 'health-human'));
        const report = {
            brainPath: '/private/vant',
            brainSource: 'models/state.json',
            checks: [{ id: 'brain', status: 'ok', detail: 'Brain exists at /private/vant', data: { path: '/private/vant', markers: true } }],
        };
        const { text, verdict } = render(report);
        assert.strictEqual(verdict.exitCode, 0, 'a healthy report must exit 0');
        assert(/Health: OK/.test(text), 'a healthy report must read OK:\n' + text);
        assert(!/Additional checks:/.test(text), 'a fully catalogued report must not grow an extra section');
    });

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    process.exit(failed === 0 ? 0 : 1);
})();
