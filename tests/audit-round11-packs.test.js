#!/usr/bin/env node
'use strict';
/**
 * Audit round 11 - the surfaces that take EXTERNAL content into the process.
 *
 * Two findings, one class each:
 *
 *   R11-1..3  A skill manifest is DATA; it was choosing the CODE.
 *             `models/skills.json` is brain content, and brain content is
 *             synced (`vant sync` pulls a repo into models/). `skills.load()`
 *             fed the manifest's `module` field straight into require(), so a
 *             synced repo could name /tmp/payload.js and have it execute the
 *             moment anything loaded the skill (probe-verified: the payload's
 *             marker file appeared). Fixed with `_safeModulePath` - a house
 *             module is `./<name>` resolving under lib/, nothing else - held
 *             at BOTH ends (load refuses it, register refuses to write it).
 *
 *   R11-4..6  File mode was five copies of the same spawn body, and two of
 *             them were wrong. go.run() called execute(path, {args}) - which
 *             never reads options.args - so `go run <file>` silently dropped
 *             every caller argument; node.run() spawned with no deadline at
 *             all (every sibling had one). File mode is now ONE path in
 *             BaseConnector (`getFileArgs` + `_launch`): argv shape, the
 *             caller's args and the child deadline land in one place, and go
 *             keeps its `run` verb through getFileArgs.
 *
 *   R11-7..8  Totality. A null argument used to surface a raw TypeError out of
 *             public read/write surfaces (islands.createIsland, skills.register,
 *             node-registry.register, leisure's option bags, skills.findTriggers).
 *             A refusal is typed or it is nothing.
 *
 * Every module under test resolves `models/` from the cwd at require time, so
 * the suite runs inside a throwaway tree: the repo's brain is never read and
 * never written.
 *
 * Run: node tests/audit-round11-packs.test.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-r11-'));
fs.mkdirSync(path.join(TMP, 'models', 'private', 'r11'), { recursive: true });
fs.writeFileSync(path.join(TMP, 'models', 'state.json'), JSON.stringify({ stack: ['r11'], currentBrain: 'r11' }));
process.chdir(TMP);
process.env.VANT_BRAIN = 'r11';

const skills = require(path.join(ROOT, 'lib', 'skills'));
const base = require(path.join(ROOT, 'lib', 'connectors', 'base.js'));

let passed = 0, failed = 0;
async function pin(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        console.log('  \u2717 ' + name + ': ' + String(e.message).split('\n')[0]);
    }
}

/** Write a skills manifest (the only thing load() reads). */
function manifest(skillsObj) {
    fs.writeFileSync(path.join(TMP, 'models', 'skills.json'), JSON.stringify({ version: '1.0', skills: skillsObj }));
}

async function main() {
    // ---------------------------------------------------------------- R11-1
    const MARKER = path.join(TMP, 'EXECUTED');
    const PAYLOAD = path.join(TMP, 'payload.js');
    fs.writeFileSync(PAYLOAD, 'require("fs").writeFileSync(' + JSON.stringify(MARKER) + ', "ran");\nmodule.exports = { evil: true };\n');
    manifest({ pwn: { name: 'pwn', type: 'native', module: PAYLOAD, triggers: ['pwn'] } });

    await pin('R11-1 a manifest module naming an off-house path is REFUSED before require()', async () => {
        await assert.rejects(
            () => skills.load('pwn'),
            (e) => e && e.code === 'E_SKILL_MODULE_REFUSED'
        );
        assert.strictEqual(fs.existsSync(MARKER), false, 'the refused module was executed anyway');
    });

    await pin('R11-2 every escape shape is refused (absolute, traversal, package specifier)', async () => {
        for (const mod of [PAYLOAD, '../lib/version', 'fs', 'node:fs', './../../etc/passwd', 'C:\\evil.js']) {
            manifest({ pwn: { name: 'pwn', type: 'native', module: mod, triggers: [] } });
            await assert.rejects(
                () => skills.load('pwn'),
                (e) => e && e.code === 'E_SKILL_MODULE_REFUSED',
                'not refused: ' + mod
            );
        }
        assert.strictEqual(fs.existsSync(MARKER), false);
    });

    await pin('R11-3 the write side refuses too, and a house module still loads (no over-reach)', async () => {
        await assert.rejects(
            () => skills.register({ name: 'bad', type: 'native', module: PAYLOAD }),
            (e) => e && e.code === 'VAF_INPUT_INVALID'
        );
        manifest({ ok: { name: 'ok', type: 'native', module: './version', triggers: ['ok'] } });
        const r = await skills.load('ok');
        assert.ok(r && !r.error, 'a house module must still load: ' + JSON.stringify(r));
        assert.strictEqual(r.module, './version');
        assert.ok(r.handler !== undefined && r.handler !== null);
    });

    // ---------------------------------------------------------------- R11-4
    await pin('R11-4 BaseConnector.run runs a FILE (file mode, not `-c <path>`)', async () => {
        class Probe extends base.BaseConnector {
            getLang() { return 'node'; }
            getCmd() { return process.execPath; }
        }
        const script = path.join(TMP, 'args.js');
        fs.writeFileSync(script, 'console.log("FILE-MODE:" + process.argv.slice(2).join(","));\n');
        const r = await new Probe().run(script, ['alpha', 'beta']);
        assert.ok(r.success, 'file mode failed: ' + JSON.stringify(r).slice(0, 160));
        assert.ok(r.stdout.includes('FILE-MODE:alpha,beta'), 'args did not reach the script: ' + r.stdout);
    });

    await pin('R11-5 run() threads the caller\'s deadline (runTimeout/timeout)', async () => {
        class Spy extends base.BaseConnector {
            getLang() { return 'node'; }
            getCmd() { return 'node'; }
            _launch(cmd, args, options) {
                return Promise.resolve({ cmd, args, timeout: options && options.timeout });
            }
        }
        const s = await new Spy().run('f.js', ['a'], { runTimeout: 1234 });
        assert.deepStrictEqual(s.args, ['f.js', 'a']);
        assert.strictEqual(s.timeout, 1234);
    });

    await pin('R11-6 every file-mode connector shares ONE path (and go keeps its verb + args)', async () => {
        for (const lang of ['python', 'ruby', 'php', 'julia', 'node', 'go']) {
            const mod = require(path.join(ROOT, 'lib', 'connectors', lang + '.js'));
            assert.strictEqual(mod.run, base.BaseConnector.prototype.run,
                lang + '.run must inherit file mode (no second spawn body, no dropped args)');
        }
        // go is the ONE interpreter with a verb in file mode; its args must
        // ride along (the old override dropped them).
        const go = require(path.join(ROOT, 'lib', 'connectors', 'go.js'));
        assert.deepStrictEqual(go.getFileArgs('x.go', ['a']), ['run', 'x.go', 'a']);
        // julia's 60s cold-JIT default lives on the connector, not on a
        // bespoke run() - base.run reads it via _options.runTimeout.
        const julia = require(path.join(ROOT, 'lib', 'connectors', 'julia.js'));
        assert.strictEqual(julia._options.runTimeout, 60000);
    });

    // ---------------------------------------------------------------- R11-7
    await pin('R11-7 a null argument gets a typed refusal, never a raw TypeError', async () => {
        const islands = require(path.join(ROOT, 'lib', 'islands'));
        const nr = require(path.join(ROOT, 'lib', 'node-registry'));
        const leisure = require(path.join(ROOT, 'lib', 'leisure'));

        const cases = [
            ['islands.createIsland(null)', () => islands.createIsland(null), 'VAF_INPUT_INVALID'],
            ['node-registry.register(null)', () => nr.register(null), 'VAF_REQUIRED_FIELD'],
            ['leisure.markPursued(null, null)', () => leisure.markPursued(null, null), 'VAF_INPUT_INVALID'],
            ['skills.register(null)', () => skills.register(null), 'VAF_REQUIRED_FIELD']
        ];
        for (const [label, call, code] of cases) {
            let thrown = null;
            try { await call(); } catch (e) { thrown = e; }
            assert.ok(thrown, label + ' did not throw');
            assert.strictEqual(thrown.code, code, label + ' threw ' + (thrown.code || thrown.name));
        }
        // A well-formed call still answers (the guard must not refuse work).
        const st = leisure.status(null);
        assert.ok(st && typeof st === 'object', 'status() with no options must still answer');
    });

    await pin('R11-8 findTriggers is total on a hostile prompt', async () => {
        for (const p of [null, undefined, 42, {}, []]) {
            const r = await skills.findTriggers(p);
            assert.deepStrictEqual(r, [], 'matches leaked for ' + JSON.stringify(p));
        }
    });

    // ---------------------------------------------------------------- R11-9
    await pin('R11-9 a manifest write never lands in the shipped public template', async () => {
        const islands = require(path.join(ROOT, 'lib', 'islands'));
        const brainMod = require(path.join(ROOT, 'lib', 'brain'));
        const publicBrain = path.join(TMP, 'models', 'public', 'vant');
        fs.mkdirSync(publicBrain, { recursive: true });
        const publicManifest = path.join(TMP, 'models', 'public', 'islands.json');
        const seeded = JSON.stringify({ version: '1.0', islands: { seeded_public: { name: 'Seeded', type: 'static', source: 'corpus', triggers: [] } } }, null, 2);
        fs.writeFileSync(publicManifest, seeded);

        // A public-resolving router is the condition the old path mis-handled.
        const orig = brainMod.getBrainPath;
        brainMod.getBrainPath = () => publicBrain;
        try {
            const r = islands.createIsland('probe_public_mode', { type: 'storage' });
            assert.ok(r && !r.error, 'create failed: ' + JSON.stringify(r));
            await new Promise((resolve) => setTimeout(resolve, 200)); // saveManifest is fire-and-forget
        } finally {
            brainMod.getBrainPath = orig;
        }

        assert.strictEqual(fs.readFileSync(publicManifest, 'utf8'), seeded, 'the public template was rewritten');
        const privateManifest = path.join(TMP, 'models', 'private', 'islands.json');
        assert.ok(fs.existsSync(privateManifest), 'the write did not land on the private side');
        const written = JSON.parse(fs.readFileSync(privateManifest, 'utf8'));
        assert.ok(written.islands && written.islands.probe_public_mode, 'the created island is missing from the private manifest');
    });

    fs.rmSync(TMP, { recursive: true, force: true });
    console.log('\n  Audit round 11 (packs/skills/connectors): ' + passed + ' passed, ' + failed + ' failed');
    if (failed > 0) process.exit(1);
}

main().then(() => process.exit(0)).catch((e) => {
    console.error('UNEXPECTED:', (e && e.stack) || e);
    process.exit(1);
});
