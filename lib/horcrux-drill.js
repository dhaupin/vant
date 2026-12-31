'use strict';

/**
 * Horcrux restore drill (vant#792 requirement 1: minting is not continuity).
 *
 * `horcrux create` proves a file was written. It proves nothing about whether
 * that file restores into a working brain, and a stone that has never been
 * restored is a hope. This module runs the rehearsal: mint (or take) a stone,
 * verify both of its claims, compare the decoded payload against the brain it
 * describes, restore it into a THROWAWAY brain, and compare what landed.
 *
 * Every step answers, and the receipt names the step that broke:
 *
 *   source   the brain exists and holds files
 *   mint     the stone was written (a credential in the brain refuses - req 5)
 *   verify   carrier + plaintext digest + brain count all agree
 *   compare  the stone holds exactly the files the brain holds, byte for byte
 *   restore  a child process restores it into a scratch brain, complete
 *   landed   the restored brain holds exactly what the stone held
 *
 * The drill never touches the operator's brain. The restore runs in a child
 * with VANT_BRAIN pinned to a throwaway name, `transform.restore` lands only
 * brain files there (`rehearsal`), and the scratch brain is reaped through
 * `vant brain delete` afterwards unless `keep` is set. The stone lives in a
 * tmp space, so the same call clears it.
 *
 * The stone is minted in the OS temp dir, never inside a brain: a stone left in
 * the brain it describes would be walked by the next drill and read as a file
 * the payload omitted. The file IO lives in the modules that already own it:
 * `brain-checksums` for the tree walk and its digests, `hash` for the payload
 * records, `storage` for the unlink, and the CLI door for the brain reap. This
 * module walks no directory and deletes no tree of its own.
 */

const crypto = require('crypto');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const DRILL_PREFIX = 'drill';
const DRILL_CHILD_TIMEOUT_MS = 180000;

/** Receipt codes, declared in lib/status-literals.js (400 / 409). */
const CODES = Object.freeze({
    NO_BRAIN: 'HORCRUX_DRILL_NO_BRAIN',
    FAILED: 'HORCRUX_DRILL_FAILED'
});

function _privateRoot() {
    const brain = require('./brain');
    return path.dirname(path.resolve(brain.getBrainPath()));
}

/** Logical content: unseal an at-rest sealed brain file, leave plaintext as-is. */
function _logicalContent(content) {
    const shared = require('./storage/shared');
    const text = Buffer.isBuffer(content) ? content.toString('utf8') : String(content);
    if (text.startsWith(shared.BRAIN_SEAL_PREFIX)) {
        return shared.unsealBrainContent(text, process.env.VANT_STORAGE_KEY || null);
    }
    return content;
}

/** `{path, sha}` rows for a tree (dot entries are skipped by the walk). */
function _walk(dir) {
    const brainChecksums = require('./brain-checksums');
    try {
        return brainChecksums.compute(dir, { decode: (bytes) => _logicalContent(bytes) })
            .files.map((f) => ({ path: f.relpath, sha: f.sha256 }));
    } catch (e) {
        return []; // an unreadable or absent tree holds nothing
    }
}

function _diff(expected, actual) {
    const want = new Map(expected.map((f) => [f.path, f.sha]));
    const got = new Map(actual.map((f) => [f.path, f.sha]));
    const missing = [...want.keys()].filter((p) => !got.has(p));
    const extra = [...got.keys()].filter((p) => !want.has(p));
    const changed = [...want.keys()].filter((p) => got.has(p) && got.get(p) !== want.get(p));
    return { missing, extra, changed };
}

function _step(name, ok, detail) {
    return { step: name, ok: Boolean(ok), detail: detail || null };
}

/** Empty-directory .keep records and dot-path runtime markers (.locks, .wal,
 * .audit) are not brain content: _walk skips them, so the payload compare must
 * ignore them too. */
function _runtimeMarker(relPath) {
    const norm = String(relPath || '').replace(/\\/g, '/');
    return norm.split('/').some((seg) => seg.startsWith('.'));
}

/**
 * Run the drill.
 *
 * @param {Object} options
 * @param {string} [options.stone]     drill THIS stone instead of minting one
 * @param {string} [options.brain]     brain to mint from (default: active)
 * @param {string} [options.password]  stone password (default: a per-run secret)
 * @param {boolean} [options.allowSecrets] permit a stone carrying a credential
 * @param {boolean} [options.keep]     keep the scratch stone and scratch brain
 * @returns {Promise<Object>} the receipt
 */
async function drill(options = {}) {
    const transform = require('./transform');
    const verify = require('./horcrux-verify');
    const brain = require('./brain');
    const hash = require('./hash');
    const storage = require('./storage');

    const steps = [];
    const failures = [];
    const fail = (code, message) => {
        failures.push({ code, message });
        return code;
    };

    const projectRoot = path.resolve(process.cwd());
    const stoneDir = os.tmpdir();
    const runId = hash.sha256(String(Date.now()) + String(process.pid)).slice(0, 8);
    const stoneName = 'vant-horcrux-drill-' + process.pid + '-' + runId + '.svg';
    // A caller-supplied stone password is honored; otherwise a per-run secret
    // from the CSPRNG (never derived from the runId printed in the filename).
    const password = typeof options.password === 'string' && options.password
        ? options.password
        : crypto.randomBytes(24).toString('hex');
    const scratchBrain = DRILL_PREFIX + process.pid + '-' + runId.slice(0, 6);
    const privateRoot = _privateRoot();
    const scratchBrainDir = path.join(privateRoot, scratchBrain);
    const receipt = {
        drill: 'fail',
        brain: null,
        brains: 0,
        files: 0,
        restored: 0,
        carrier: null,
        digest: null,
        scratch: { stone: path.join(stoneDir, stoneName), brain: scratchBrain },
        steps,
        failures
    };

    const reap = () => {
        if (options.keep) return;
        // The reap rides the operator's own door: `vant brain delete` refuses a
        // malformed name, refuses the ACTIVE brain, and reports what it could
        // not remove. VANT_BRAIN is cleared so the scratch name is never the
        // active one from the CLI's point of view.
        try {
            spawnSync(process.execPath, [path.join(ROOT, 'bin', 'brain.js'), 'delete', scratchBrain, '--yes'], {
                cwd: projectRoot,
                encoding: 'utf8',
                timeout: DRILL_CHILD_TIMEOUT_MS,
                env: Object.assign({}, process.env, { VANT_BRAIN: '' })
            });
        } catch (e) { /* best effort: the next sweep names any residue */ }
        try {
            new storage.FileStorage({ basePath: stoneDir }).delete(stoneName);
        } catch (e) { /* best effort */ }
    };

    let stonePath = options.stone ? path.resolve(options.stone) : null;

    // ---- source -----------------------------------------------------------
    // `vant --brain <name> drill` sets VANT_BRAIN and strips the flag before
    // the child runs, so getBrainPath() (env-aware) is the source of truth for
    // the name as well as the directory. getCurrentBrain() is the unpinned
    // module pointer and labelled a pinned drill with the default brain, then
    // minted an empty stone for that wrong scope.
    const sourceDir = options.brain ? path.join(privateRoot, options.brain) : brain.getBrainPath();
    const brainName = options.brain || path.basename(sourceDir);
    receipt.brain = brainName;
    const sourceFiles = _walk(sourceDir);
    if (!sourceFiles.length) {
        const code = fail(CODES.NO_BRAIN,
            'brain ' + brainName + ' holds no files at ' + sourceDir + ' - there is nothing to rehearse');
        steps.push(_step('source', false, { brain: brainName, dir: sourceDir, files: 0, code: CODES.NO_BRAIN }));
        receipt.code = code;
        reap();
        return receipt;
    }
    steps.push(_step('source', true, { brain: brainName, dir: sourceDir, files: sourceFiles.length }));

    // ---- mint -------------------------------------------------------------
    if (!stonePath) {
        stonePath = path.join(stoneDir, stoneName);
        try {
            await transform.toHorcrux(stonePath, {
                password,
                brains: [brainName],
                trustedOutputPath: true,
                allowSecrets: options.allowSecrets === true
            });
        } catch (e) {
            const code = fail(e && e.code ? e.code : CODES.FAILED, String((e && e.message) || e));
            steps.push(_step('mint', false, { code }));
            receipt.code = code;
            reap();
            return receipt;
        }
    }
    steps.push(_step('mint', true, { stone: stonePath, minted: !options.stone }));

    // ---- verify -----------------------------------------------------------
    const verdict = verify.verifyStone(stonePath, { password });
    receipt.carrier = verdict.carrier || null;
    receipt.digest = verdict.digest || null;
    receipt.brains = verdict.brains || 0;
    receipt.files = verdict.files || 0;
    if (verdict.status !== 'verified') {
        const code = fail(verdict.code || CODES.FAILED, verdict.error || ('stone is ' + verdict.status));
        steps.push(_step('verify', false, { status: verdict.status, code }));
        receipt.code = code;
        reap();
        return receipt;
    }
    steps.push(_step('verify', true, { carrier: verdict.carrier, digest: verdict.digest, brains: verdict.brains }));

    // ---- compare ----------------------------------------------------------
    let data;
    try {
        data = await transform.fromHorcrux(stonePath, { password });
    } catch (e) {
        const code = fail(e && e.code ? e.code : CODES.FAILED, String((e && e.message) || e));
        steps.push(_step('compare', false, { code }));
        receipt.code = code;
        reap();
        return receipt;
    }
    let held;
    try {
        held = verify.records(data)
            .filter((r) => !_runtimeMarker(r.path))
            .map((r) => ({ path: r.path, sha: hash.sha256(_logicalContent(r.content)) }));
    } catch (e) {
        const code = fail(CODES.FAILED, 'cannot read the stone payload content: ' + String((e && e.message) || e));
        steps.push(_step('compare', false, { code }));
        receipt.code = code;
        reap();
        return receipt;
    }
    const heldDiff = _diff(sourceFiles, held);
    if (heldDiff.missing.length || heldDiff.changed.length || heldDiff.extra.length) {
        const code = fail(CODES.FAILED,
            'the stone does not hold the brain it describes (missing ' + heldDiff.missing.length +
            ', changed ' + heldDiff.changed.length + ', extra ' + heldDiff.extra.length + ')');
        steps.push(_step('compare', false, Object.assign({ code }, heldDiff)));
        receipt.code = code;
        reap();
        return receipt;
    }
    steps.push(_step('compare', true, { files: held.length }));

    // ---- restore (a child, so the operator's brain is never the target) ---
    const script = `
        const transform = require(${JSON.stringify(path.join(ROOT, 'lib', 'transform.js'))});
        (async () => {
            const data = await transform.fromHorcrux(process.argv[1], {
                password: process.env.VANT_BRAIN_PASSWORD || null
            });
            const r = await transform.restore(data, {
                rehearsal: true,
                targetBrain: process.argv[2]
            });
            console.log('DRILL:' + JSON.stringify({
                complete: r.complete === true,
                verdict: r.verdict || null,
                brainFiles: r.brainFiles || null,
                refused: (r.refused || []).length,
                errors: (r.errors || []).length
            }));
        })().catch((e) => console.log('DRILL:' + JSON.stringify({
            threw: true, code: (e && e.code) || null, message: String((e && e.message) || e)
        })));
    `;
    const gateStrict = (process.env.VANT_GATE_STRICT === undefined || process.env.VANT_GATE_STRICT === '')
        ? '0'
        : process.env.VANT_GATE_STRICT;
    const child = spawnSync(process.execPath, ['-e', script, stonePath, scratchBrain], {
        cwd: projectRoot,
        encoding: 'utf8',
        timeout: DRILL_CHILD_TIMEOUT_MS,
        env: Object.assign({}, process.env, {
            VANT_BRAIN: scratchBrain,
            VANT_ALLOW_SCRATCH_BRAIN: '1',
            VANT_BRAIN_PASSWORD: password,
            VANT_GATE_STRICT: gateStrict
        })
    });
    const line = String(child.stdout || '').split('\n').find((l) => l.startsWith('DRILL:'));
    if (!line) {
        const code = fail(CODES.FAILED,
            'the restore child answered nothing (exit ' + child.status + '): ' +
            String(child.stderr || child.stdout || '').trim().slice(-300));
        steps.push(_step('restore', false, { code }));
        receipt.code = code;
        reap();
        return receipt;
    }
    const restored = JSON.parse(line.slice('DRILL:'.length));
    if (restored.threw || !restored.complete) {
        const code = fail(restored.code || CODES.FAILED,
            'the restore was not complete' + (restored.verdict ? ' (' + restored.verdict + ')' : '') +
            (restored.message ? ': ' + restored.message : '') +
            (restored.refused ? ' (' + restored.refused + ' refused)' : ''));
        steps.push(_step('restore', false, { code, restored }));
        receipt.code = code;
        reap();
        return receipt;
    }
    receipt.restored = (restored.brainFiles && restored.brainFiles.landed) || 0;
    steps.push(_step('restore', true, restored.brainFiles || {}));

    // ---- landed -----------------------------------------------------------
    const landed = _walk(scratchBrainDir);
    const landedDiff = _diff(sourceFiles, landed);
    if (landedDiff.missing.length || landedDiff.changed.length || landedDiff.extra.length) {
        const code = fail(CODES.FAILED,
            'the restored brain does not match the source (missing ' + landedDiff.missing.length +
            ', changed ' + landedDiff.changed.length + ', extra ' + landedDiff.extra.length + ')');
        steps.push(_step('landed', false, Object.assign({ code: CODES.FAILED }, landedDiff)));
        receipt.code = code;
        reap();
        return receipt;
    }
    steps.push(_step('landed', true, { files: landed.length }));

    receipt.drill = 'pass';
    receipt.code = null;
    reap();
    return receipt;
}

module.exports = { drill, _walk, _diff };
