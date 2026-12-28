/**
 * Audit round 57 — an operator's output path is honoured, a library path is walled
 *
 * THE GAP: `toHorcrux` ran every output path through `vaf.checkPathTraversal`,
 * whose system-prefix deny list blocks `/tmp/`, `/home/…`, `/var/…`. So the
 * documented `vant horcrux create <path>` could not write a backup to a mounted
 * drive, the operator's home, or a temp dir: measured
 * `node bin/horcrux.js create /tmp/r57.svg` -> printed the path, then
 * `Error: Path traversal blocked`, exit 1. The library wall is right for a path
 * that may come from data; it is wrong for the destination an operator typed.
 *
 * THE LAW now: two lanes, one direction.
 *   - default (library): the full VAF wall, unchanged — absolute system paths
 *     and any `..` refuse.
 *   - trustedOutputPath (the CLI's explicit destination): absolute paths
 *     outside the workspace are allowed; `..` traversal, an unexpanded `~`,
 *     a null byte and the system directories still refuse, BY NAME.
 *
 * Pins:
 *   L1  library + trustedOutputPath writes an absolute /tmp stone (discriminating)
 *   L2  library without the flag still refuses /tmp (the wall is preserved)
 *   L3  trusted + '../escape.svg' refuses traversal (security control)
 *   L4  trusted + '/etc/…' refuses a system directory (security control)
 *   C1  the real CLI writes an absolute stone and exits 0 (discriminating)
 *   C2  the real CLI still writes a relative stone (behaviour control)
 *   C3  the real CLI refuses '../…' with a named traversal refusal (security)
 *
 * Run: node tests/audit-round57-horcruxpath.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const { runNode, runBin, spawnCollect } = require('./_child');
const SCRATCH_BRAIN = require('./scratch-brain').scratchBrain(
    'r57horc' + Date.now().toString(36)
);
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-r57-horcrux-'));

let passed = 0;
const failures = [];

async function test(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failures.push(name + ': ' + (e && e.message ? e.message : e));
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? String(e.message).split('\n')[0] : e));
    }
}

function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }
function rmrf(p) { try { fs.rmSync(p, { recursive: true, force: true }); } catch (e) { /* absent */ } }

/** Library calls run in a child (cwd = a throwaway tree) so a stone never lands in the repo. */
function libChild(body) {
    const script = `
        const transform = require(${JSON.stringify(path.join(ROOT, 'lib', 'transform.js'))});
        (async () => {
            const out = await (async () => { ${body} })();
            console.log('R57:' + JSON.stringify(out));
        })().catch((e) => {
            console.log('R57:' + JSON.stringify({ threw: true, code: e && e.code, message: e && e.message }));
        });
    `;
    return runNode(script, { cwd: TMP, timeoutMs: 60000 });
}

function parse(stdout) {
    const line = String(stdout || '').split('\n').find((l) => l.startsWith('R57:'));
    assert(line, 'child printed no verdict: ' + String(stdout).slice(-200));
    return JSON.parse(line.slice('R57:'.length));
}

function cliEnv() {
    // The scratch brain and its override travel into the CLI child; the password
    // rides the env (never argv) so the deprecation path is not exercised here.
    return {
        ...process.env,
        VANT_BRAIN: SCRATCH_BRAIN,
        VANT_ALLOW_SCRATCH_BRAIN: '1',
        VANT_BRAIN_PASSWORD: 'round57pw'
    };
}

async function main() {
    console.log('\n\u23f1  AUDIT ROUND 57 (HORCRUX OUTPUT PATH) PINS\n');
    fs.writeFileSync(path.join(ROOT, 'models', 'private', SCRATCH_BRAIN, 'identity.md'),
        '# identity\n\nA scratch brain for the round-57 output-path pins.\n');

    const absStone = path.join(TMP, 'absolute.svg');

    // ---------------------------------------------------------------- L1
    await test('L1 library + trustedOutputPath writes an absolute /tmp stone', async () => {
        rmrf(absStone);
        const out = parse(await libChild(`
            return await transform.toHorcrux(${JSON.stringify(absStone)}, {
                password: 'round57pw', brains: [${JSON.stringify(SCRATCH_BRAIN)}], trustedOutputPath: true
            });
        `));
        assert(!out.threw, 'trusted absolute output was refused: ' + (out.code || '') + ' ' + (out.message || ''));
        assert(fs.existsSync(absStone), 'the stone was not written at ' + absStone);
        assert(fs.statSync(absStone).size > 1000, 'the stone is suspiciously small');
        assert(fs.readFileSync(absStone, 'utf8').includes('<svg'), 'the stone is not an SVG carrier');
    });

    // ---------------------------------------------------------------- L2
    await test('L2 library without the flag still refuses /tmp (wall preserved)', async () => {
        const out = parse(await libChild(`
            return await transform.toHorcrux(${JSON.stringify(path.join(TMP, 'untrusted.svg'))}, {
                password: 'round57pw', brains: [${JSON.stringify(SCRATCH_BRAIN)}]
            });
        `));
        assert(out.threw === true, 'an untrusted absolute path was accepted');
        assert(out.code === 'SECURITY_PATH_TRAVERSAL', 'wrong code: ' + out.code);
        assert(!fs.existsSync(path.join(TMP, 'untrusted.svg')), 'a refused path was written');
    });

    // ---------------------------------------------------------------- L3
    await test('L3 trusted + ../escape.svg still refuses traversal', async () => {
        const out = parse(await libChild(`
            return await transform.toHorcrux('../r57-escape.svg', {
                password: 'round57pw', brains: [${JSON.stringify(SCRATCH_BRAIN)}], trustedOutputPath: true
            });
        `));
        assert(out.threw === true, 'a trusted traversal path was accepted');
        assert(out.code === 'SECURITY_PATH_TRAVERSAL', 'wrong code: ' + out.code);
        assert(/traversal/i.test(String(out.message)), 'the refusal does not name traversal: ' + out.message);
    });

    // ---------------------------------------------------------------- L4
    await test('L4 trusted + /etc/… still refuses a system directory', async () => {
        const out = parse(await libChild(`
            return await transform.toHorcrux('/etc/vant-r57.svg', {
                password: 'round57pw', brains: [${JSON.stringify(SCRATCH_BRAIN)}], trustedOutputPath: true
            });
        `));
        assert(out.threw === true, 'a trusted system-directory path was accepted');
        assert(out.code === 'SECURITY_PATH_TRAVERSAL', 'wrong code: ' + out.code);
        assert(/system directory/i.test(String(out.message)), 'the refusal does not name the system directory: ' + out.message);
    });

    // ---------------------------------------------------------------- C1
    await test('C1 the CLI writes an absolute stone and exits 0', async () => {
        const cliStone = path.join(TMP, 'cli-absolute.svg');
        rmrf(cliStone);
        const stdout = await runBin(path.join(ROOT, 'bin', 'horcrux.js'),
            ['create', cliStone, '--brains', SCRATCH_BRAIN],
            { cwd: ROOT, env: cliEnv(), timeoutMs: 90000 });
        assert(fs.existsSync(cliStone), 'the CLI did not write ' + cliStone + ' :: ' + String(stdout).slice(-200));
        assert(fs.readFileSync(cliStone, 'utf8').includes('<svg'), 'the CLI output is not an SVG carrier');
        assert(String(stdout).includes(path.resolve(cliStone)), 'the CLI did not print the absolute path it wrote');
    });

    // ---------------------------------------------------------------- C2
    await test('C2 the CLI still writes a relative stone', async () => {
        const rel = 'tmp/r57-relative-' + Date.now().toString(36) + '.svg';
        const relAbs = path.join(ROOT, rel);
        rmrf(relAbs);
        try {
            const stdout = await runBin(path.join(ROOT, 'bin', 'horcrux.js'),
                ['create', rel, '--brains', SCRATCH_BRAIN],
                { cwd: ROOT, env: cliEnv(), timeoutMs: 90000 });
            assert(fs.existsSync(relAbs), 'the relative path was not written :: ' + String(stdout).slice(-200));
        } finally {
            rmrf(relAbs);
        }
    });

    // ---------------------------------------------------------------- C3
    await test('C3 the CLI refuses ../ with a named traversal refusal', async () => {
        let err = null;
        try {
            await runBin(path.join(ROOT, 'bin', 'horcrux.js'),
                ['create', '../r57-cli-escape.svg', '--brains', SCRATCH_BRAIN],
                { cwd: ROOT, env: cliEnv(), timeoutMs: 90000 });
        } catch (e) { err = e; }
        assert(err, 'the CLI accepted an escaping path');
        assert(err.code !== 0, 'wrong exit code: ' + err.code);
        assert(/traversal/i.test(String(err.stderr || '')), 'the refusal does not name traversal: ' + String(err.stderr || '').slice(-200));
        assert(!fs.existsSync(path.join(ROOT, '..', 'r57-cli-escape.svg')), 'an escaping path was written');
    });

    // ---------------------------------------------------------------- L5/L6
    // An INSTALL that lives under a blocked prefix is still the tree the tool
    // was asked to operate on: a CI runner's /home/runner/work/..., a
    // developer's ~/src/vant. Before this fix the library lane refused every
    // absolute path inside such an install, so `horcrux-verify` and
    // `horcrux-decode-refusal` were red on every GitHub runner and green only
    // on a /workspace machine. The pin recreates that shape without copying the
    // tree: a symlink under the home dir, loaded with --preserve-symlinks, so
    // the module's own __dirname sits under /home.
    let HOME_LINK = null;
    try {
        // The pin needs a blocked prefix (as on a CI runner under /home). On a
        // host whose home is elsewhere (e.g. /workspace), use /tmp so L6 still
        // exercises the wall outside the install.
        const home = path.resolve(os.homedir());
        const blocked = ['/etc/', '/usr/', '/bin/', '/sbin/', '/var/', '/root/', '/home/', '/tmp/', '/opt/', '/boot/', '/dev/', '/sys/', '/proc/', '/snap/'];
        const base = blocked.some((p) => home.startsWith(p)) ? home : os.tmpdir();
        HOME_LINK = path.join(base, 'vant-r57-install-' + process.pid);
        rmrf(HOME_LINK);
        fs.symlinkSync(ROOT, HOME_LINK, 'dir');
    } catch (e) {
        console.log('  - L5/L6/L7 skipped (home is not writable: ' + (e && e.code) + ')');
        HOME_LINK = null;
    }
    if (HOME_LINK) {
        const linkedVaf = path.join(HOME_LINK, 'lib', 'vaf.js');
        const runProbe = async (script) => parse((await spawnCollect(process.execPath,
            ['--preserve-symlinks', '--preserve-symlinks-main', '-e', script],
            { label: 'r57-home-probe', cwd: HOME_LINK, timeoutMs: 60000 })).stdout);

        await test('L5 an absolute path INSIDE an install under a blocked prefix is allowed', async () => {
            const out = await runProbe(`
                const path = require('path');
                const vaf = require(${JSON.stringify(linkedVaf)});
                const install = ${JSON.stringify(HOME_LINK)};
                console.log('R57:' + JSON.stringify({
                    inside: vaf.checkPathTraversal(path.join(install, 'models', 'private', 'x.svg')),
                    outside: vaf.checkPathTraversal(path.join(install, '..', 'r57-outside.svg')),
                    system: vaf.checkPathTraversal('/etc/passwd')
                }));
            `);
            assert(!out.inside.blocked, 'an in-install absolute path was blocked: ' + out.inside.reason);
        });

        await test('L6 the wall outside that install is intact', async () => {
            const out = await runProbe(`
                const path = require('path');
                const vaf = require(${JSON.stringify(linkedVaf)});
                const install = ${JSON.stringify(HOME_LINK)};
                console.log('R57:' + JSON.stringify({
                    outside: vaf.checkPathTraversal(path.join(install, '..', 'r57-outside.svg')),
                    system: vaf.checkPathTraversal('/etc/passwd')
                }));
            `);
            assert(out.outside.blocked, 'a path outside the install was allowed');
            assert(out.system.blocked, '/etc/passwd was allowed');
        });

        await test('L7 the end-to-end mint writes an absolute in-install stone (the CI shape)', async () => {
            const stone = path.join(HOME_LINK, 'models', 'private', SCRATCH_BRAIN, 'r57-home.svg');
            rmrf(stone);
            const out = await runProbe(`
                const transform = require(${JSON.stringify(path.join(HOME_LINK, 'lib', 'transform.js'))});
                (async () => {
                    await transform.toHorcrux(${JSON.stringify(stone)}, {
                        password: 'round57pw', brains: [${JSON.stringify(SCRATCH_BRAIN)}]
                    });
                    console.log('R57:' + JSON.stringify({ wrote: true }));
                })().catch((e) => console.log('R57:' + JSON.stringify({ threw: true, code: e && e.code, message: e && e.message })));
            `);
            assert(!out.threw, 'the mint refused: ' + (out.code || '') + ' ' + (out.message || ''));
            assert(fs.existsSync(stone), 'no stone was written at ' + stone);
            rmrf(stone);
        });

        rmrf(HOME_LINK);
    }

    rmrf(TMP);
    console.log('\n' + passed + ' passed, ' + failures.length + ' failed');
    if (failures.length) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failures.length ? 1 : 0);
}

main().catch((e) => {
    console.error('suite crashed: ' + (e && e.stack ? e.stack : e));
    process.exit(1);
});
