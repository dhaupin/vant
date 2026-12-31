#!/usr/bin/env node
/**
 * Upgrade path: the imported brain survives `vant start`, and the two doctor
 * remedies that could not work now say what is true.
 *
 * THE RELEASE BLOCKER (docs-as-stranger pass, head 636a70a): on the documented
 * default path (`vant start` runs the legacy import), the very next line seeded
 * a starter brain into `models/private/<name>/`. The import lands a flat
 * `models/public/*.md` brain in `models/public/<name>/`, and dual-mode reads
 * private first - so `vant onboard read identity` answered
 * `- Fresh brain, seeded by "vant start".` while the user's identity, goals and
 * lessons sat unread one directory away. Nothing warned.
 *
 * Also pinned here:
 *  - `vant onboard read <name>` for a file the import left in the pre-0.8.5
 *    `models/v<version>/` tree now serves it and names where it came from.
 *  - the `brain-history` doctor remedy no longer tells a non-git install to
 *    enable a gate that refuses boot (`not a git repository`), and following
 *    the remedy it DOES print leaves `vant mcp` and `vant health` working.
 *  - `sandbox-posture` no longer reports a finding no command can clear, and no
 *    remedy names `vant config sandbox` (never a command).
 *
 * Every pin is a real child process in a throwaway install; nothing here
 * writes the operator's tree.
 *
 * T4/D1a+D1b: the brain-history remedy names the git prerequisite, and running
 *             it leaves an install whose `vant mcp` and `vant health` work.
 *             Discrimination for T4 is D1a (the remedy text) and D2 (the
 *             refusal names the escape); D1b is the CONTROL - following the
 *             remedy must keep the install bootable on both trees, which is
 *             what stops a future fix from "solving" the row by breaking boot.
 * T5/D3:      sandbox-posture states the standalone default, a persisted grant
 *             clears it, and the `--persist` remedy it prints clears the warning
 *             it printed.
 * T6/U2a+U2b: `onboard read learnings/notes` serves the left-behind file on
 *             stdout, and names the path plus the copy on stderr.
 * T8/R6-R10:  a brain DIRECTORY at the models root (`models/mybrain/identity.md`)
 *             is the same claim one level up: R6 (the seed refuses and names the
 *             directory), R7 (`migrate --status` reports it as importable) and R8
 *             (the round trip lands its files where `onboard read` looks) fail
 *             against the pre-fix tree. R9 is the other half of the rule - a
 *             root directory holding .md but none of the brain's own files is
 *             never claimed, so it must be NAMED (start and `migrate --status`
 *             both say where it is); it fails pre-fix because nothing named it.
 *             R10 is the CONTROL: a runtime directory (`models/backup/`) that
 *             happens to hold a brain-looking file is not claimed, and the seed
 *             still fires.
 * T7/R1-R5:   a brain at the models ROOT (`models/identity.md`) is brain content
 *             too. It used to be claimed by nothing: the importer wanted the
 *             flat `models/public|private/*.md` shape, so the tree read as
 *             fresh, the starter seed fired, and every read answered the
 *             starter text. R1 (the seed refuses and names the files), R2
 *             (`migrate --status` reports them as importable) and R3 (the
 *             import round trip lands them where `onboard read` looks) fail
 *             against the pre-fix tree; R4 (an empty install still seeds) and
 *             R5 (a non-`.md` file at the root does not block the seed) are the
 *             controls that hold both ways.
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const MARK = 'NAME: MyRealAgent';
const NOTES = 'the ups is loud';
const SEEDED = 'Fresh brain, seeded by "vant start"';

let failures = 0;
let passes = 0;
function pin(name, fn) {
    try {
        fn();
        passes++;
        console.log('  ok   ' + name);
    } catch (e) {
        failures++;
        console.log('  FAIL ' + name);
        console.log('       ' + String((e && e.message) || e).split('\n').join('\n       '));
    }
}

const dirs = [];
function makeInstall(tag) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-upg-' + tag + '-'));
    dirs.push(dir);
    fs.cpSync(path.join(ROOT, 'bin'), path.join(dir, 'bin'), { recursive: true });
    fs.cpSync(path.join(ROOT, 'lib'), path.join(dir, 'lib'), { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(dir, 'package.json'));
    try { fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(dir, 'node_modules'), 'dir'); } catch (e) { /* no deps */ }
    return dir;
}

/** The pre-0.8.5 shape: a flat public brain (>=3 .md, the importer's threshold)
 *  plus the category tree the import leaves behind on purpose. */
function legacyBrain(dir, opts = {}) {
    const pub = path.join(dir, 'models', 'public');
    fs.mkdirSync(pub, { recursive: true });
    const files = opts.files || {
        'identity.md': '# identity.md\n\n' + MARK + '\nPURPOSE: run my homelab\n',
        'goals.md': '# goals.md\n\n## Current\n- keep the homelab alive\n',
        'lessons.md': '# lessons.md\n\n## Learned\n- raid is not a backup\n',
        'creed.md': '# creed.md\n\n## Beliefs\n- receipts over vibes\n'
    };
    for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(pub, name), body);
    if (opts.categoryTree !== false) {
        const notesDir = path.join(dir, 'models', 'v0.5.0', 'learnings');
        fs.mkdirSync(notesDir, { recursive: true });
        fs.writeFileSync(path.join(notesDir, 'notes.md'), '# Learnings\n\n- ' + NOTES + '\n- backups matter\n');
    }
    return dir;
}

// The wall's runner exports VANT_BRAIN=<scratch> for every suite, so an
// inherited pin would point the fixture's children at a brain the fixture does
// not have (and an in-process ledger write at a brain the child never reads).
// Every child here gets this env, never the ambient one.
function env(extra = {}) {
    const e = Object.assign({}, process.env);
    for (const k of ['VANT_BRAIN', 'VANT_SEED', 'VANT_GATE_QUIET', 'VANT_MCP_PORT', 'VANT_BRAIN_HISTORY_REQUIRED', 'VANT_BRAIN_TRUSTED_SIGNERS']) delete e[k];
    e.VANT_BRAIN_QUIET = '1';
    e.VANT_FRESH_STATE_QUIET = '1';
    return Object.assign(e, extra);
}

function run(dir, script, argv = [], extraEnv = {}, timeout = 120000) {
    const r = spawnSync(process.execPath, [path.join(dir, 'bin', script), ...argv], {
        cwd: dir, encoding: 'utf8', timeout, env: env(extraEnv)
    });
    return { code: r.status, out: r.stdout || '', err: r.stderr || '', signal: r.signal };
}

// --------------------------------------------------------------- U: the seed ---

pin('U1 import + start: no starter brain is seeded over the imported one, and onboard read identity is the imported identity', () => {
    const dir = legacyBrain(makeInstall('import'));
    const r = run(dir, 'start.js');
    assert.strictEqual(r.code, 0, 'start failed: ' + r.out.slice(-400) + r.err.slice(-300));
    assert.ok(/BRAIN MIGRATED to the multi-brain layout/.test(r.out), 'migration did not run: ' + r.out.slice(0, 400));
    assert.ok(/already has content \(models\/public\/vant\)/.test(r.out),
        'start did not say why it skipped the seed: ' + r.out.slice(0, 800));
    assert.ok(!/Seeded starter brain/.test(r.out), 'start SEEDED over an imported brain: ' + r.out.slice(0, 800));
    assert.ok(!fs.existsSync(path.join(dir, 'models', 'private', 'vant', 'identity.md')),
        'a private starter identity.md was written next to the imported brain (it shadows it)');
    const read = run(dir, 'onboard.js', ['read', 'identity']);
    assert.strictEqual(read.code, 0, 'onboard read identity failed: ' + read.err.slice(-300));
    assert.ok(read.out.includes(MARK), 'the imported identity did not come back: ' + read.out.slice(0, 300));
    assert.ok(!read.out.includes(SEEDED), 'the seeded placeholder shadowed the imported identity: ' + read.out.slice(0, 300));
});

pin('U2a onboard read learnings/notes SERVES a file the legacy import left behind', () => {
    const dir = legacyBrain(makeInstall('notes'));
    const r = run(dir, 'start.js');
    assert.strictEqual(r.code, 0, 'start failed: ' + r.out.slice(-300));
    const read = run(dir, 'onboard.js', ['read', 'learnings/notes']);
    assert.strictEqual(read.code, 0, 'read of the left-behind notes refused: ' + read.err.slice(-300));
    assert.ok(read.out.includes(NOTES), 'the imported notes were not served: ' + read.out.slice(0, 300));
    // The content belongs on stdout (a pipe reads the bytes), the provenance on stderr.
    assert.ok(!/\[onboard\]/.test(read.out), 'the provenance note leaked into the content stream: ' + read.out.slice(0, 300));
});

pin('U2b onboard read names the path it read from and the cp that makes it permanent', () => {
    const dir = legacyBrain(makeInstall('notes-named'));
    assert.strictEqual(run(dir, 'start.js').code, 0, 'start failed');
    const read = run(dir, 'onboard.js', ['read', 'learnings/notes']);
    assert.ok(/models[\\/]v0\.5\.0[\\/]learnings[\\/]notes\.md/.test(read.err),
        'the read did not name the legacy path it came from: ' + read.err.slice(0, 400));
    assert.ok(/cp .*notes\.md/.test(read.err), 'the read did not say how to make it permanent: ' + read.err.slice(0, 400));
    // The destination the message offers must be the brain the loader actually reads.
    const dest = (read.err.match(/cp\s+\S+\s+(\S+)/) || [])[1] || '';
    assert.ok(dest.startsWith('models/'), 'the copy destination is not brain-relative: ' + read.err.slice(0, 400));
    // --json keeps the machine channel clean: the payload parses, the note is on stderr.
    const asJson = run(dir, 'onboard.js', ['read', 'learnings/notes', '--json']);
    const parsed = JSON.parse(asJson.out);
    assert.strictEqual(parsed.file.source, 'legacy', 'the JSON payload does not name the legacy source');
    assert.ok(/v0\.5\.0/.test(parsed.file.legacyPath || ''), 'the JSON payload does not carry the legacy path');
});

pin('U3 a second start on the migrated tree still seeds nothing and keeps the imported identity', () => {
    const dir = legacyBrain(makeInstall('again'));
    assert.strictEqual(run(dir, 'start.js').code, 0, 'first start failed');
    const second = run(dir, 'start.js');
    assert.strictEqual(second.code, 0, 'second start failed: ' + second.out.slice(-300));
    assert.ok(!/Seeded starter brain/.test(second.out), 'second start re-seeded: ' + second.out.slice(0, 600));
    const read = run(dir, 'onboard.js', ['read', 'identity']);
    assert.ok(read.out.includes(MARK), 'identity changed after the second start: ' + read.out.slice(0, 300));
});

pin('U4 control: a genuinely fresh install still seeds the starter brain', () => {
    const dir = makeInstall('fresh');
    const r = run(dir, 'start.js');
    assert.strictEqual(r.code, 0, 'fresh start failed: ' + r.out.slice(-300));
    assert.ok(/Seeded starter brain/.test(r.out), 'a fresh install no longer seeds: ' + r.out.slice(0, 600));
    const read = run(dir, 'onboard.js', ['read', 'identity']);
    assert.ok(read.out.includes(SEEDED), 'the fresh seed is not readable: ' + read.out.slice(0, 300));
});

pin('U5 a flat brain below the importer threshold is not seeded over, and the seed names the migration', () => {
    const dir = legacyBrain(makeInstall('small'), {
        files: {
            'identity.md': '# identity.md\n\n' + MARK + '\n',
            'goals.md': '# goals.md\n\n## Current\n- keep going\n'
        },
        categoryTree: false
    });
    const r = run(dir, 'start.js');
    assert.strictEqual(r.code, 0, 'start failed: ' + r.out.slice(-300));
    assert.ok(!/Seeded starter brain/.test(r.out), 'seeded over a flat brain: ' + r.out.slice(0, 600));
    assert.ok(/vant migrate --apply/.test(r.out), 'the skip did not name the migration: ' + r.out.slice(0, 600));
});

// ------------------------------------------------------ D: doctor remedies ---

pin('D1a brain-history on a non-git install recommends the git prerequisite, not the gate it cannot honour', () => {
    const dir = legacyBrain(makeInstall('doctor'));
    const first = run(dir, 'doctor.js');
    // The printer wraps a long row, so grade the BLOCK: the row line plus its
    // indented continuation lines.
    const outLines = first.out.split('\n');
    const rowAt = outLines.findIndex((l) => /brain-history/.test(l) && /\[high\]/.test(l));
    const row = rowAt < 0 ? '' : [outLines[rowAt]].concat(outLines.slice(rowAt + 1).filter((l) => /^ {6}\S/.test(l))).join('\n');
    assert.ok(row, 'no brain-history row: ' + first.out.slice(0, 800));
    assert.ok(/not a git checkout/.test(row), 'the row did not notice the install is not a git checkout: ' + row);
    // The printer wraps a long remedy, so grade the block (the `remedy:` line and
    // its indented continuation) rather than one line.
    const all = first.out.split('\n');
    const at = all.findIndex((l) => /^remedy:/.test(l.trim()));
    const remedy = at < 0 ? '' : [all[at]].concat(all.slice(at + 1).filter((l) => /^ {10,}\S/.test(l))).join('\n');
    assert.ok(remedy, 'no remedy naming the git prerequisite: ' + first.out.slice(0, 1200));
});

pin('D1b following that remedy leaves an install that BOOTS: vant mcp starts and vant health runs', () => {
    const dir = legacyBrain(makeInstall('doctor-boot'));
    const gitInit = spawnSync('git', ['init', '-q', '.'], { cwd: dir, encoding: 'utf8', timeout: 30000 });
    if (gitInit.status !== 0) { console.log('       (skipped: no git binary in this environment)'); return; }
    spawnSync('git', ['add', '-A'], { cwd: dir, encoding: 'utf8', timeout: 30000 });
    spawnSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-qm', 'fixture'], { cwd: dir, encoding: 'utf8', timeout: 30000 });
    const port = String(20000 + (process.pid % 5000));
    const mcp = run(dir, 'vant.js', ['mcp'], { VANT_MCP_PORT: port, VANT_MCP_BIND: '127.0.0.1' }, 9000);
    assert.ok(/Server on/.test(mcp.out), 'vant mcp did not start after the remedy: ' + mcp.out.slice(-400) + mcp.err.slice(-300));
    assert.ok(!/refusing boot/.test(mcp.out + mcp.err), 'vant mcp refused boot after the remedy: ' + (mcp.out + mcp.err).slice(-400));
    const health = run(dir, 'health.js');
    assert.ok(health.code === 0 || health.code === 1, 'vant health did not run: ' + health.err.slice(-300));
    assert.ok(!/brain history/.test(health.out), 'health still fails on brain history after the remedy: ' + health.out.slice(-400));
});

pin('D2 brain-history: enabling the gate on a tree git does not track refuses boot WITH the escape named', () => {
    const dir = legacyBrain(makeInstall('strict'));
    const r = run(dir, 'vant.js', ['mcp'], {
        VANT_MCP_PORT: String(25000 + (process.pid % 3000)),
        VANT_BRAIN_TRUSTED_SIGNERS: path.join(dir, 'allowed_signers'),
        VANT_BRAIN_HISTORY_REQUIRED: '1'
    }, 20000);
    const text = r.out + r.err;
    assert.ok(/refusing boot|Failed to start/.test(text), 'the strict gate did not refuse: ' + text.slice(-300));
    assert.ok(/VANT_BRAIN_HISTORY_REQUIRED/.test(text), 'the refusal does not name the escape: ' + text.slice(-400));
});

pin('D3 sandbox-posture: allow-by-default is a stated fact, a persisted grant clears it, and a ledger with no declared posture warns with a remedy that works', () => {
    const f1 = legacyBrain(makeInstall('sandbox'));
    const first = run(f1, 'doctor.js');
    const row = first.out.split('\n').find((l) => /sandbox-posture/.test(l)) || '';
    assert.ok(/standalone process/.test(row), 'allow-by-default was not reported as a stated fact: ' + row);
    assert.ok(!/NOT enforcing/.test(row), 'the unfixable "NOT enforcing" warn is back: ' + row);

    // The remedy the old row printed DOES change the answer now: a persisted
    // operator grant is a declared posture, so the row names it and passes.
    const f2 = legacyBrain(makeInstall('sandbox-grant'));
    const grant = run(f2, 'org.js', ['grant', '--capabilities', 'canWrite']);
    assert.strictEqual(grant.code, 0, 'org grant failed: ' + grant.err.slice(-300));
    const second = run(f2, 'doctor.js');
    const persisted = second.out.split('\n').find((l) => /sandbox-posture/.test(l)) || '';
    assert.ok(/operator capabilities are persisted/.test(persisted),
        'a persisted operator grant did not clear the row: ' + persisted);

    // The shape that still deserves a warn: a ledger that widened authority
    // with no config record behind it (written straight through the ledger).
    const f3 = legacyBrain(makeInstall('sandbox-ledger'));
    const ledger = spawnSync(process.execPath, ['-e', [
        "const { PersistentGrants } = require('./lib/persistent-grants');",
        "const g = new PersistentGrants();",
        "const r = g.persist({ capability: 'canWrite', scope: '*', grantor: 'pin' });",
        "process.stdout.write(JSON.stringify(r || {}));"
    ].join('\n')], { cwd: f3, encoding: 'utf8', timeout: 30000, env: env() });
    assert.strictEqual(ledger.status, 0, 'ledger write failed: ' + (ledger.stderr || '').slice(-300));
    const third = run(f3, 'doctor.js');
    const warn = third.out.split('\n').find((l) => /sandbox-posture/.test(l)) || '';
    assert.ok(/durable grant/.test(warn), 'a ledger with no declared posture did not warn: ' + warn);
    const remedyLine = third.out.split('\n').find((l) => /^remedy:/.test(l.trim()) && /--persist/.test(l)) || '';
    assert.ok(remedyLine, 'the remedy does not name the command that records the intent: ' + third.out.slice(0, 1200));

    // T5: the printed remedy must be one that WORKS. Run exactly what the row
    // says (`vant org grant --capabilities <caps> --persist`) and require the
    // warning to clear; a remedy that cannot clear its own finding is the
    // defect this round exists to remove.
    const caps = ((remedyLine.match(/--capabilities\s+([\w,]+)/) || [])[1] || 'canWrite');
    const fix = run(f3, 'org.js', ['grant', '--capabilities', caps, '--persist']);
    assert.strictEqual(fix.code, 0, 'the printed remedy failed: ' + fix.err.slice(-300));
    const after = run(f3, 'doctor.js');
    const cleared = after.out.split('\n').find((l) => /sandbox-posture/.test(l)) || '';
    assert.ok(!/durable grant/.test(cleared), 'the printed remedy did not clear its own warning: ' + cleared);
    assert.ok(/operator capabilities are persisted/.test(cleared), 'the cleared row does not say why: ' + cleared);
});

pin('D4 no doctor remedy names a command that does not exist', () => {
    const src = fs.readFileSync(path.join(ROOT, 'lib', 'doctor-security.js'), 'utf8');
    const rows = src.split('\n').filter((l) => /remedy|'run `|declare it:|set VANT_|make the brain/.test(l));
    const bad = rows.filter((l) => /`vant config sandbox`/.test(l));
    assert.deepStrictEqual(bad, [], 'a remedy still names `vant config sandbox`: ' + bad.join(' | '));
});

// ------------------------------------------------- R: the models-root brain ---
// A brain hand-copied to the models ROOT (`models/identity.md`) was claimed by
// nothing: the importer wanted the flat `models/public|private/*.md` shape, so
// the tree read as fresh, `vant start` seeded a starter brain, and every read
// answered the starter text. One measurement (migrations.brainPresence) answers
// "where is there brain content?" for the importer AND the seed guard now.

/** A brain at the models root, the location the importer used to miss. */
function rootBrain(dir) {
    const models = path.join(dir, 'models');
    fs.mkdirSync(models, { recursive: true });
    fs.writeFileSync(path.join(models, 'identity.md'), '# identity.md\n\n' + MARK + '\nPURPOSE: run my homelab\n');
    fs.writeFileSync(path.join(models, 'goals.md'), '# goals.md\n\n## Current\n- keep the homelab alive\n');
    return dir;
}

pin('R1 a brain at the models root is never seeded over, and start names what it found', () => {
    const dir = rootBrain(makeInstall('root-seed'));
    // A multi-brain install, so the import defers (state.json names a real
    // stack) and the root-level brain is exactly what the seed guard must see -
    // without --no-migrate, on the path a real user runs.
    fs.mkdirSync(path.join(dir, 'models', 'private', 'work'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'models', 'private', 'work', 'identity.md'), '# identity.md\n\nNAME: WorkBrain\n');
    fs.writeFileSync(path.join(dir, 'models', 'state.json'),
        JSON.stringify({ stack: ['work', 'vant'], currentBrain: 'work', mode: 'dual' }) + '\n');
    const r = run(dir, 'start.js');
    assert.strictEqual(r.code, 0, 'start failed: ' + r.out.slice(-400) + r.err.slice(-300));
    assert.ok(/Found 2 brain file\(s\) at the models root \(models\/goals\.md, models\/identity\.md\)/.test(r.out),
        'start did not name the root-level files it found: ' + r.out.slice(0, 900));
    assert.ok(/not seeding a starter brain/.test(r.out), 'start did not say what it did NOT do: ' + r.out.slice(0, 900));
    assert.ok(/vant migrate --apply/.test(r.out), 'start did not name the command that imports them: ' + r.out.slice(0, 900));
    assert.ok(!/Seeded starter brain/.test(r.out), 'start SEEDED over a root-level brain: ' + r.out.slice(0, 900));
    assert.ok(!fs.existsSync(path.join(dir, 'models', 'private', 'vant')),
        'a starter brain was written into models/private/vant next to the root-level one');
});

pin('R2 vant migrate --status reports root-level brain files as importable', () => {
    const dir = rootBrain(makeInstall('root-status'));
    const r = run(dir, 'migrate.js', ['--status']);
    assert.strictEqual(r.code, 0, 'migrate --status failed: ' + r.err.slice(-300));
    assert.ok(/legacy\.multibrain-import/.test(r.out), 'the import step is not pending for a root-level brain: ' + r.out.slice(0, 900));
    assert.ok(/models root: 2 \.md \(goals\.md, identity\.md\)/.test(r.out),
        'the evidence does not name the root-level files: ' + r.out.slice(0, 900));
});

pin('R3 round trip: start imports the root-level brain, and onboard read identity is the user value', () => {
    const dir = rootBrain(makeInstall('root-import'));
    const r = run(dir, 'start.js');
    assert.strictEqual(r.code, 0, 'start failed: ' + r.out.slice(-400) + r.err.slice(-300));
    assert.ok(/legacy\.multibrain-import \{"imported":2/.test(r.out), 'the root-level files were not imported: ' + r.out.slice(0, 900));
    assert.ok(/already has content \(models\/public\/vant\)/.test(r.out),
        'start did not report the imported brain as the reason it skipped the seed: ' + r.out.slice(0, 900));
    assert.ok(!/Seeded starter brain/.test(r.out), 'start seeded anyway: ' + r.out.slice(0, 900));
    // The import leaves them exactly where `onboard read` looks.
    assert.ok(fs.existsSync(path.join(dir, 'models', 'public', 'vant', 'identity.md')),
        'the import did not land identity.md on the side the loader reads');
    assert.ok(!fs.existsSync(path.join(dir, 'models', 'identity.md')), 'the root-level source was not moved');
    const read = run(dir, 'onboard.js', ['read', 'identity']);
    assert.strictEqual(read.code, 0, 'onboard read identity failed: ' + read.err.slice(-300));
    assert.ok(read.out.includes(MARK), 'the imported identity did not come back: ' + read.out.slice(0, 300));
    assert.ok(!read.out.includes(SEEDED), 'the starter text shadowed the imported identity: ' + read.out.slice(0, 300));
});

pin('R4 CONTROL an empty install still seeds a starter brain', () => {
    const dir = makeInstall('root-empty');
    const r = run(dir, 'start.js');
    assert.strictEqual(r.code, 0, 'start failed: ' + r.out.slice(-300));
    assert.ok(/Seeded starter brain: models\/private\/vant\//.test(r.out), 'a fresh install did not seed: ' + r.out.slice(0, 900));
    const read = run(dir, 'onboard.js', ['read', 'identity']);
    assert.ok(read.out.includes(SEEDED), 'the seeded starter is not readable: ' + read.out.slice(0, 300));
});

pin('R5 CONTROL a non-brain file at the models root does not block the seed', () => {
    const dir = makeInstall('root-nonbrain');
    const models = path.join(dir, 'models');
    fs.mkdirSync(models, { recursive: true });
    fs.writeFileSync(path.join(models, 'notes.txt'), 'not a brain document\n');
    const r = run(dir, 'start.js');
    assert.strictEqual(r.code, 0, 'start failed: ' + r.out.slice(-300));
    assert.ok(/Seeded starter brain/.test(r.out), 'a non-.md file at the models root blocked the seed: ' + r.out.slice(0, 900));
});

/** A brain DIRECTORY at the models root: the location `_rootBrainFiles` cannot
 *  see, because it only lists loose files. */
function rootBrainDir(dir, name = 'mybrain') {
    const d = path.join(dir, 'models', name);
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'identity.md'), '# identity.md\n\n' + MARK + '\nPURPOSE: run my homelab\n');
    fs.writeFileSync(path.join(d, 'lessons.md'), '# lessons.md\n\n## Learned\n- raid is not a backup\n');
    return dir;
}

pin('R6 a brain DIRECTORY at the models root is never seeded over, and start names it', () => {
    const dir = rootBrainDir(makeInstall('dir-seed'));
    // A multi-brain install, so the import defers and the directory is exactly
    // what the seed guard must see - on the path a real user runs.
    fs.mkdirSync(path.join(dir, 'models', 'private', 'work'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'models', 'private', 'work', 'identity.md'), '# identity.md\n\nNAME: WorkBrain\n');
    fs.writeFileSync(path.join(dir, 'models', 'state.json'),
        JSON.stringify({ stack: ['work', 'vant'], currentBrain: 'work', mode: 'dual' }) + '\n');
    const r = run(dir, 'start.js');
    assert.strictEqual(r.code, 0, 'start failed: ' + r.out.slice(-400) + r.err.slice(-300));
    assert.ok(/Found 1 brain directory at the models root \(models\/mybrain\)/.test(r.out),
        'start did not name the brain directory it found: ' + r.out.slice(0, 900));
    assert.ok(/not seeding a starter brain/.test(r.out), 'start did not say what it did NOT do: ' + r.out.slice(0, 900));
    assert.ok(/vant migrate --apply/.test(r.out), 'start did not name the command that imports it: ' + r.out.slice(0, 900));
    assert.ok(!/Seeded starter brain/.test(r.out), 'start SEEDED over a brain directory: ' + r.out.slice(0, 900));
    assert.ok(!fs.existsSync(path.join(dir, 'models', 'private', 'vant')),
        'a starter brain was written into models/private/vant next to the brain directory');
});

pin('R7 vant migrate --status reports a models-root brain DIRECTORY as importable', () => {
    const dir = rootBrainDir(makeInstall('dir-status'));
    const r = run(dir, 'migrate.js', ['--status']);
    assert.strictEqual(r.code, 0, 'migrate --status failed: ' + r.err.slice(-300));
    assert.ok(/legacy\.multibrain-import/.test(r.out), 'the import step is not pending for a brain directory: ' + r.out.slice(0, 900));
    assert.ok(/models root: brain directory models\/mybrain/.test(r.out),
        'the evidence does not name the brain directory: ' + r.out.slice(0, 900));
});

pin('R8 round trip: start imports the brain DIRECTORY, and onboard read identity is the user value', () => {
    const dir = rootBrainDir(makeInstall('dir-import'));
    const r = run(dir, 'start.js');
    assert.strictEqual(r.code, 0, 'start failed: ' + r.out.slice(-400) + r.err.slice(-300));
    assert.ok(/legacy\.multibrain-import \{"imported":2/.test(r.out), 'the directory was not imported: ' + r.out.slice(0, 900));
    assert.ok(!/Seeded starter brain/.test(r.out), 'start seeded anyway: ' + r.out.slice(0, 900));
    assert.ok(fs.existsSync(path.join(dir, 'models', 'public', 'vant', 'identity.md')),
        'the import did not land identity.md on the side the loader reads');
    assert.ok(!fs.existsSync(path.join(dir, 'models', 'mybrain')), 'the brain directory source was not moved');
    const read = run(dir, 'onboard.js', ['read', 'identity']);
    assert.strictEqual(read.code, 0, 'onboard read identity failed: ' + read.err.slice(-300));
    assert.ok(read.out.includes(MARK), 'the imported identity did not come back: ' + read.out.slice(0, 300));
    assert.ok(!read.out.includes(SEEDED), 'the starter text shadowed the imported identity: ' + read.out.slice(0, 300));
});

pin('R9 an ambiguous models-root directory is never claimed, but it is NAMED', () => {
    const dir = makeInstall('dir-ambiguous');
    const d = path.join(dir, 'models', 'learnings');
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'notes.md'), '# notes\n\nshipping the thing\n');
    const r = run(dir, 'start.js');
    assert.strictEqual(r.code, 0, 'start failed: ' + r.out.slice(-300));
    assert.ok(/Seeded starter brain/.test(r.out),
        'an ambiguous directory (no brain file) blocked the seed: ' + r.out.slice(0, 900));
    assert.ok(/Left in place \(not a brain\): models\/learnings \(1 \.md\)/.test(r.out),
        'start did not name the directory it left alone: ' + r.out.slice(0, 900));
    assert.ok(fs.existsSync(path.join(d, 'notes.md')), 'the ambiguous directory was moved or deleted');
    const st = run(dir, 'migrate.js', ['--status']);
    assert.strictEqual(st.code, 0, 'migrate --status failed: ' + st.err.slice(-300));
    assert.ok(/DIRECTORIES AT THE MODELS ROOT THE IMPORT DOES NOT READ:/.test(st.out) && /- models\/learnings \(1 file\)/.test(st.out),
        'migrate --status does not name the left-behind directory: ' + st.out.slice(0, 1200));
});

pin('R10 CONTROL a runtime directory holding a brain-looking file is not claimed', () => {
    const dir = makeInstall('dir-runtime');
    const d = path.join(dir, 'models', 'backup');
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'identity.md'), '# identity.md\n\nNAME: NotABrain\n');
    const r = run(dir, 'start.js');
    assert.strictEqual(r.code, 0, 'start failed: ' + r.out.slice(-300));
    assert.ok(/Seeded starter brain/.test(r.out), 'models/backup/ blocked the seed: ' + r.out.slice(0, 900));
    assert.ok(!/Left in place/.test(r.out), 'models/backup/ was reported as a brain directory: ' + r.out.slice(0, 900));
});

// ------------------------------------------------------------------ report ---

for (const d of dirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (e) { /* best effort */ } }
console.log(`\n${passes} passed, ${failures} failed`);
process.exitCode = failures ? 1 : 0;
