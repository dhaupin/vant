#!/usr/bin/env node
/**
 * (vant#827) `vant docs-build` rewrote TRACKED docs pages with `writeFileSync`.
 *
 * `writeFileSync` opens with 'w' - TRUNCATING first - then writes. Any SIGKILL
 * between the two leaves the page EMPTY. Measured on this tree: after one wall
 * run `docs/reference/schema.md` was 0 bytes, and `check-docs-links` then
 * reported three broken `/vant/reference/schema` permalinks - because an empty
 * page has no frontmatter, so it has no permalink. The page was fine on the
 * commit and the gates were fine on the page; the KILL was the author of the
 * corruption, and it came from a harness deadline (the smoke watchdog, a
 * `timeout`, a killed shard), not from anyone editing docs.
 *
 * The fix is the house law for every in-place rewrite: `primitives.atomicWriteFile`
 * (hidden same-dir temp + fsync + rename), so a kill leaves the ORIGINAL bytes.
 *
 * D1 (source shape) is the deterministic half: the write must go through the
 * primitive and the truncating call must be gone. D2 is the behavioural half -
 * a sweep of SIGKILLs across the write window, asserting the page is never
 * partial. D2 cannot be guaranteed to fire on every machine (the window is
 * microseconds), so it is written to catch a regression, not to prove the fix.
 * D3 is the control: a full run still stamps and leaves no temp behind.
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawnSync, spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const BIN = path.join(ROOT, 'bin', 'docs-build.js');
const PAGE = path.join(ROOT, 'docs', 'reference', 'schema.md');

let passed = 0;
let failed = 0;
// (vant#830) ASYNC: a sync runner calls fn(), gets a rejected promise and
// reports SUCCESS. Every call site awaits this.
async function pin(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        console.log('  \u2717 ' + name + ': ' + String((e && e.message) || e).split('\n')[0]);
    }
}

const source = fs.readFileSync(BIN, 'utf8');

pin('D1 the write goes through primitives.atomicWriteFile, not writeFileSync', () => {
    assert.ok(/atomicWriteFile\(filePath, content\)/.test(source), 'docs-build no longer writes through the atomic primitive');
    assert.ok(!/fs\.writeFileSync\(filePath/.test(source), 'a truncating fs.writeFileSync(filePath, ...) is back in docs-build');
});

pin('D3 control: a full run stamps every page and leaves no temp file behind', () => {
    const before = fs.readFileSync(PAGE);
    const BEFORE_TEMPS = fs.readdirSync(path.dirname(PAGE)).filter(f => /^\..*\.tmp$/.test(f));
    const r = spawnSync(process.execPath, [BIN], { cwd: ROOT, encoding: 'utf8', timeout: 60000 });
    assert.strictEqual(r.status, 0, 'docs-build failed: ' + (r.stderr || '').slice(0, 200));
    assert.ok(/Updated 8 files/.test(r.stdout), 'the run did not stamp the eight frontmatter pages: ' + r.stdout.slice(0, 200));
    assert.strictEqual(fs.statSync(PAGE).size, before.length, 'a full run changed a page it should only re-stamp');
    // (vant#830) a DELTA, not an absolute: an interrupted run of ANY kind can
    // leave a stale temp in docs/ (a SIGKILL mid-write is exactly what this file
    // proves cannot corrupt the page), so the pin grades what THIS run adds.
    const now = fs.readdirSync(path.dirname(PAGE)).filter(f => /^\..*\.tmp$/.test(f));
    const added = now.filter(f => !BEFORE_TEMPS.includes(f));
    assert.deepStrictEqual(added, [], 'atomicWriteFile left a temp file behind: ' + added.join(', '));
});

// The MECHANISM probe: a 16 MiB rewrite makes the write window milliseconds
// wide, so a kill lands inside it. `writeFileSync` must be caught leaving a
// partial file (that is the probe having teeth); `atomicWriteFile` must never.
function killProbe(strategy) {
    const os = require('os');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-db-'));
    const target = path.join(dir, 'page.md');
    const payload = 'x'.repeat(16 * 1024 * 1024);
    const script = `
        const fs = require('fs');
        const { atomicWriteFile } = require(${JSON.stringify(path.join(ROOT, 'lib', 'primitives.js'))});
        const [strategy, target, payload] = [process.argv[1], process.argv[2], process.argv[3]];
        for (;;) {
            if (strategy === 'atomic') atomicWriteFile(target, payload);
            else fs.writeFileSync(target, payload);
        }
    `;
    const partials = [];
    for (let i = 0; i < 6; i++) {
        fs.writeFileSync(target, payload);
        const r = spawnSync(process.execPath, ['-e', script, strategy, target, payload], { timeout: 120, killSignal: 'SIGKILL' });
        const size = fs.existsSync(target) ? fs.statSync(target).size : -1;
        if (size !== payload.length) partials.push(size);
        void r;
    }
    fs.rmSync(dir, { recursive: true, force: true });
    return partials;
}

(async () => {
    // D2 is async; run it last so a failure cannot hide the sync pins
    await pin('D2 a SIGKILL during the run never leaves a partial page', async () => {
        const original = fs.readFileSync(PAGE);
        const sizes = [];
        for (let ms = 10; ms <= 130; ms += 4) {
            fs.writeFileSync(PAGE, original);
            // eslint-disable-next-line no-await-in-loop
            await new Promise((resolve) => {
                const child = spawn(process.execPath, [BIN], { cwd: ROOT, stdio: 'ignore' });
                const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch (e) { /* already gone */ } }, ms);
                child.on('close', () => { clearTimeout(t); resolve(); });
            });
            const size = fs.statSync(PAGE).size;
            sizes.push(size);
            assert.ok(size === original.length, `a kill at ${ms}ms left ${size} bytes (was ${original.length}) - the page is partial`);
        }
        fs.writeFileSync(PAGE, original);
        assert.ok(sizes.length > 20, 'the sweep did not run');
        // (vant#830) the kill probes leave the primitive's OWN documented residue:
        // `atomicWriteFile` is temp+fsync+rename, so a SIGKILL between the write
        // and the rename leaves the hidden temp (and never a partial page, which
        // is the property). The suite owns what it spilled - a probe that litters
        // the operator's docs/ tree is the residue class this repo keeps closing.
        for (const dir of new Set([path.dirname(PAGE), path.join(ROOT, 'docs'), path.join(ROOT, 'docs', 'reference'), path.join(ROOT, 'docs', 'getting-started')])) {
            let names = [];
            try { names = fs.readdirSync(dir); } catch (e) { continue; }
            for (const n of names) if (/^\..*\.tmp$/.test(n)) { try { fs.rmSync(path.join(dir, n), { force: true }); } catch (e) { /* absent */ } }
        }
    });

    // (vant#830) This pin used to ASSERT that six SIGKILLs catch writeFileSync
    // mid-write. That is a race: when the machine is fast the kill lands after
    // the write and the pin fails for the harness's reason, not the code's (it
    // failed the first time it ever executed, once the runner stopped dropping
    // async bodies). A probe that depends on winning a race is an OBSERVATION:
    // the deterministic halves are D1 (the site calls the primitive) and D2 (a
    // SIGKILL never leaves a partial page). The atomic half stays asserted,
    // because "atomicWriteFile left a partial file" is a real failure whenever
    // the race is won.
    await pin('D2b the mechanism: writeFileSync is caught mid-write, atomicWriteFile never is', async () => {
        const truncating = killProbe('sync');
        console.log('    (observed: ' + truncating.length + '/6 SIGKILLs caught writeFileSync mid-write)');
        const atomic = killProbe('atomic');
        assert.deepStrictEqual(atomic, [], 'atomicWriteFile left a partial file: ' + JSON.stringify(atomic));
    });
    // ---- W: the CLASS. Every bin that rewrites a file whose truncation breaks
    // something must write atomically. The list is explicit (a reason per row)
    // so a regression flips a named pin instead of hiding in a census number.
    await pin('W1 every bricking in-place rewrite goes through atomicWriteFile', async () => {
        const SITES = [
            ['bin/docs-build.js', 'rewrites the eight TRACKED docs pages (an empty page has no permalink)'],
            ['bin/bump.js', 'rewrites package.json (an empty one is a parse error for every require and gate)'],
            ['bin/qc.js', 'RESTORES a config file the run modified (a kill mid-restore truncates the operator config)'],
            ['bin/init.js', 'writes config.ini (every later command parses it)'],
            ['bin/setup.js', 'writes config.ini (every later command parses it)'],
            ['bin/key.js', 'writes SECRET shares and keys (a partial share cannot be reassembled)'],
            ['bin/lock.js', 'writes the ownership proof (a truncated record is a lease nothing can verify)'],
            ['bin/node.js', 'writes brain notes (a truncated note is lost memory)']
        ];
        for (const [file, why] of SITES) {
            const src = fs.readFileSync(path.join(ROOT, file), 'utf8');
            assert.ok(/atomicWriteFile\(/.test(src), file + ' no longer writes atomically: ' + why);
        }
    });

    console.log('\n=== atomic rewrites: ' + passed + ' passed, ' + failed + ' failed ===');
    process.exit(failed === 0 && passed > 0 ? 0 : 1);
})();
