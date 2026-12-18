'use strict';

/**
 * Shared backup-safety for horcrux writes (pass 23).
 *
 * Both `vant horcrux refresh` and `vant snapshot` overwrite horcrux files
 * whose ONLY copy may be that file — the discovered boot horcrux is a
 * disaster-recovery artifact. toHorcrux's atomicWriteFile guarantees a
 * crash never leaves a PARTIAL file, but nothing guaranteed the fresh
 * CONTENT is decryptable before the old backup is gone: a successful
 * encode of corrupt data still replaced the good copy.
 *
 * safeWriteHorcrux is the contract both CLIs now share:
 *   1. If the target does NOT exist → write directly (nothing to protect).
 *   2. If it DOES exist → encode to a sibling .tmp file, round-trip
 *      validate the tmp (decode + structure), THEN rename over the target.
 *   3. Any failure BEFORE the rename → original untouched, tmp removed,
 *      error thrown with the original error attached. A failure AFTER the
 *      rename (final-file re-verify) restores the captured original
 *      byte-for-byte via a fresh tmp + atomic rename before rethrowing.
 *
 * All paths are resolved against getRepoRoot() (VANT_REPO_ROOT-aware), so
 * the flow is cwd-independent — UNLESS `opts.anchorRoot` overrides the
 * anchor (pass 25): writers of USER-TREE artifacts (e.g. backup.create,
 * whose outputPath is cwd-relative by design) pass anchorRoot =
 * process.cwd() so the tmp/rename dance happens in the caller's project,
 * never in the install tree.
 */

const path = require('path');
const fs = require('fs');
const anchor = require('./anchor');
const primitives = require('./primitives');
const errors = require('./error');  // (pass 169) backbone wiring: coded errors

/**
 * Encode `encode(relPath, opts)` safely into `relTarget`.
 *
 * @param {string} relTarget repo-relative path of the horcrux to write
 * @param {Object} opts
 *   - encode:  async (relPath, opts) => write result; receives a
 *              repo-relative path to write to (REQUIRED)
 *   - decode:  async (relPath, opts) => parsed horcrux data (REQUIRED)
 *   - validate: (data) => { valid, errors } | true | undefined (optional;
 *              when it returns { valid: false } the write is aborted)
 *   - label:   string for log/error messages (default: 'horcrux')
 *   - log:     (msg) => void, optional progress logger
 *   - anchorRoot: directory all paths anchor at (default: repo root via
 *              lib/anchor; pass process.cwd() for user-tree artifacts)
 *   - All other opts are forwarded to encode/decode (password etc.)
 * @returns {Promise<{usedTmp: boolean, replaced: boolean, target: string,
 *                     absTarget: string, size: number|null, result: object,
 *                     data: object|null}>}
 */
async function safeWriteHorcrux(relTarget, opts = {}) {
    const { encode, decode, validate, label = 'horcrux', log = () => {} } = opts;
    if (typeof encode !== 'function' || typeof decode !== 'function') {
        throw new errors.VantError('safeWriteHorcrux requires encode and decode callbacks', { code: errors.CODES.VAF_INPUT_INVALID });
    }

    const root = opts.anchorRoot ? path.resolve(opts.anchorRoot) : anchor.getRepoRoot();
    const absTarget = path.isAbsolute(relTarget) ? relTarget : path.join(root, relTarget);
    const useAbs = path.isAbsolute(relTarget) ? relTarget : null;

    // (pass 23.1) toHorcrux/fromHorcrux resolve their (relative) paths
    // against process.cwd(), but this helper anchors everything at the repo
    // root. Temporarily chdir so both anchors agree — found live when a
    // dispatcher-routed refresh from a foreign cwd encoded the tmp into the
    // CALLER'S tree while the stat/cleanup looked at the repo's.
    const prevCwd = process.cwd();
    const cwdMoved = prevCwd !== root;
    if (cwdMoved) process.chdir(root);

    const exists = fs.existsSync(absTarget);
    // Repo-relative sibling tmp — vaf.checkPathTraversal blocks absolute
    // paths, so encode/decode always receive a RELATIVE path (resolved from
    // the repo root, which transform.toHorcrux treats as its anchor).
    const relTmp = (useAbs
        ? path.relative(root, useAbs)
        : String(relTarget)).replace(/\.svg$/i, '') + '.tmp.svg';
    const absTmp = path.join(root, relTmp);

    const cleanupTmp = () => { try { fs.rmSync(absTmp, { force: true }); } catch (e) { /* best effort */ } };

    if (!exists) {
        // New target: nothing to protect, write directly.
        let result;
        let data = null;
        try {
            result = await encode(useAbs || relTarget, opts);
            log(`   ${label} written: ${absTarget}`);
            // Even new targets get the round-trip when a decode callback is
            // provided — a fresh backup that cannot decrypt is worthless.
            if (opts.validate || !opts.skipDecodeOnNew) {
                try {
                    data = await decode(useAbs || relTarget, opts);
                    if (validate) {
                        const v = validate(data);
                        if (v && v.valid === false) {
                            throw new errors.VantError('post-encode validation failed: ' + ((v.errors || []).join('; ') || 'unknown'), { code: errors.CODES.VAF_VALIDATION_FAILED });
                        }
                    }
                } catch (e) {
                    // The (unvalidated) new file exists; leave it but tell the
                    // caller loudly — do NOT pretend the backup is good.
                    e.message = `${label} written but FAILED round-trip validation: ${e.message}`;
                    throw e;
                }
            }
        } catch (e) {
            // A failed encode/round-trip must not strand the process in the
            // anchor dir (the existing-target branch restores cwd too).
            if (cwdMoved) process.chdir(prevCwd);
            throw e;
        }
        if (cwdMoved) process.chdir(prevCwd);
        try { require('./event').emit('horcrux:safe-write', { target: useAbs || relTarget, usedTmp: false, label, timestamp: Date.now() }); } catch (e) { /* bus never blocks */ }
        return { usedTmp: false, replaced: false, target: useAbs || relTarget, absTarget, size: result && result.size || null, result, data };
    }

    // Existing target: tmp → validate → rename → RE-VERIFY. Never touch the
    // original until the fresh content provably decodes, and verify the
    // final file decodes after the rename.
    log(`   ${label}: existing backup — tmp-write, validate, then replace`);
    try {
        const result = await encode(relTmp, opts);

        const stat = fs.existsSync(absTmp) ? fs.statSync(absTmp) : null;
        // Sanity floor for real stego horcruxes (tens of KB); the unit-test
        // fakes are tiny, so anything the DECODER accepts passes here.
        if (!stat || !stat.size) {
            throw new errors.VantError(`encoded output suspiciously small (${stat ? stat.size : 0} bytes)`, { code: errors.CODES.VAF_VALIDATION_FAILED });
        }

        const data = await decode(relTmp, opts);
        if (validate) {
            const v = validate(data);
            if (v && v.valid === false) {
                cleanupTmp();
                throw new errors.VantError('post-encode validation failed: ' + ((v.errors || []).join('; ') || 'unknown'), { code: errors.CODES.VAF_VALIDATION_FAILED });
            }
        }

        // (pass 25.1) Capture the ORIGINAL's bytes before the rename — the
        // only point where the old content still exists. Horcruxes are tens
        // of KB, so a memory buffer is cheap, and it keeps the rename itself
        // atomic (a .bak dance would leave a window where the target is
        // missing if the process died mid-flight).
        const originalBytes = fs.readFileSync(absTarget);

        fs.renameSync(absTmp, absTarget);

        // (pass 25) Post-rename re-verify. Write-back writers (transform.
        // restore re-encodes after a restore) can corrupt the FINAL file in
        // ways the tmp check could not see — the backup becomes garbage
        // AND the original is already gone. If the final file fails to
        // decode, restore the captured original so the failure never
        // destroys the last good copy.
        let finalData = data;
        let finalSize = stat.size;
        try {
            const recheck = await decode(relTarget, opts);
            if (validate) {
                const v = validate(recheck);
                if (v && v.valid === false) {
                    throw new errors.VantError('post-rename validation failed: ' + ((v.errors || []).join('; ') || 'unknown'), { code: errors.CODES.VAF_VALIDATION_FAILED });
                }
            }
            finalData = recheck;
        } catch (recheckErr) {
            // The rename already moved the tmp ONTO the target, so absTmp no
            // longer exists. Restore via primitives.atomicWriteFile (hidden
            // tmp + fsync + atomic rename) — never read absTmp here (the
            // rename consumed it) and never write the target in place (a
            // partial write would finish the job the corruption started).
            let restored = true;
            try {
                primitives.atomicWriteFile(absTarget, originalBytes);
            } catch (restoreErr) {
                restored = false;
                recheckErr.message = `${label} replaced but FAILED post-rename verification AND ` +
                    `the original could NOT be restored (${restoreErr.message}): ${recheckErr.message}`;
            }
            if (restored) {
                recheckErr.message = `${label} replaced but FAILED post-rename verification ` +
                    `(original restored byte-for-byte): ${recheckErr.message}`;
            }
            if (cwdMoved) process.chdir(prevCwd);
            throw recheckErr;
        }

        log(`   ${label}: replaced existing backup ${absTarget}`);
        if (cwdMoved) process.chdir(prevCwd);
        try { require('./event').emit('horcrux:safe-write', { target: useAbs || relTarget, usedTmp: true, label, timestamp: Date.now() }); } catch (e) { /* bus never blocks */ }
        return { usedTmp: true, replaced: true, target: useAbs || relTarget, absTarget, size: finalSize, result, data: finalData };
    } catch (e) {
        cleanupTmp();
        if (cwdMoved) process.chdir(prevCwd);
        if (!/replaced but FAILED post-rename/.test(e.message)) {
            e.message = `${label} refresh failed (original left untouched): ${e.message}`;
        }
        throw e;
    }
}

/**
 * (vant#716) MAY `create` WRITE HERE?
 *
 * `refresh` is the verb that re-seals a stone in place. `create` MINTS a
 * snapshot, and in a tree that already carries a stone (or a stone without a
 * live brain) it replaces the only copy with a fresh, possibly empty, one -
 * and the stone stays a valid file, so nothing reds.
 *
 * The rules, in order:
 *   1. `force` (--force / --overwrite) allows the write and says so.
 *   2. An existing TARGET is refused: that is the stone the write replaces.
 *   3. A new target is allowed, whether or not a live brain or another stone
 *      exists: nothing is overwritten. A first mint in a fresh install has no
 *      brain yet, and refusing it would block the documented first run (the
 *      measured #716 case is an existing target, which rule 2 covers).
 *
 * `discoveredStone` stays in the answer for diagnostics: it says which stone
 * the operator may want `refresh` on, but it is not a refusal reason.
 *
 * Pure decision function plus one `existsSync`; the caller does the writing.
 *
 * @param {{targetPath:string, discoveredStone?:string|null, hasBrain?:boolean,
 *          brainPath?:string, force?:boolean}} opts
 * @returns {{allowed:boolean, code:string|null, target:string,
 *            discoveredStone:string|null, hasBrain:boolean, force:boolean,
 *            message:string}}
 */
function createOverwriteVerdict(opts = {}) {
    const target = path.resolve(String(opts.targetPath || ''));
    const force = opts.force === true;
    const stone = opts.discoveredStone ? path.resolve(String(opts.discoveredStone)) : null;
    const hasBrain = opts.hasBrain === true;
    const base = { target, discoveredStone: stone, hasBrain, force };

    if (force) {
        return Object.assign(base, {
            allowed: true,
            code: null,
            message: 'forced: the operator asked to overwrite an existing stone'
        });
    }
    if (fs.existsSync(target)) {
        return Object.assign(base, {
            allowed: false,
            code: 'HORCRUX_CREATE_OVERWRITE',
            message: 'refused: ' + target + ' already exists - `create` would replace that stone with a fresh snapshot, and the stone may be the only copy of its brain. The safe verb is `vant horcrux refresh`, which re-seals the boot stone in place. To overwrite on purpose, pass --force.'
        });
    }
    return Object.assign(base, {
        allowed: true,
        code: null,
        message: hasBrain
            ? 'a live brain with a new stone path: create may write'
            : 'a new stone path: create may write' + (stone ? ' (the existing stone at ' + stone + ' is untouched)' : '')
    });
}

/**
 * (vant#765) WHICH BRAIN DID THIS STONE CAPTURE?
 *
 * `create` derives its default target from the active brain. When
 * `models/state.json` is absent the resolver still answers a name (its
 * `source` says `models/state.json` even for the fallback, so the file's
 * EXISTENCE is the only honest signal). In a tree that holds several brains
 * that guess is silently wrong: the stone
 * verifies (the bytes are real) and describes a brain the caller never named.
 * Nothing errors, which is the worst failure shape for a backup.
 *
 * So: a guessed brain is allowed only when the guess cannot be wrong — no
 * brain directory yet (a genuinely fresh install, the documented first mint),
 * or exactly one (nothing to confuse). More than one, and the caller must say
 * which (`--brain=<name>`, or an env pin) or accept the default on purpose
 * (`--force`).
 *
 * @returns {{allowed:boolean, code:(string|null), brain:(string|null),
 *            candidates:string[], message:string}}
 */
function brainAmbiguityVerdict(opts = {}) {
    const brainFlag = typeof opts.brainFlag === 'string' && opts.brainFlag ? opts.brainFlag : null;
    const force = opts.force === true;
    const stackPresent = opts.stackPresent === true;
    const pinned = opts.pinned === true;
    const candidates = Array.isArray(opts.candidates) ? opts.candidates.filter((c) => typeof c === 'string' && c) : [];
    const base = { brain: brainFlag, candidates: candidates.slice(), force, stackPresent, pinned };

    if (brainFlag) {
        return Object.assign(base, { allowed: true, code: null, message: 'named: the operator chose the brain with --brain' });
    }
    if (pinned) {
        return Object.assign(base, { allowed: true, code: null, message: 'named: an environment pin chose the brain' });
    }
    if (force) {
        return Object.assign(base, { allowed: true, code: null, message: 'forced: the operator accepted the default brain' });
    }
    if (stackPresent) {
        return Object.assign(base, { allowed: true, code: null, message: 'resolved: models/state.json named the brain' });
    }
    if (candidates.length <= 1) {
        return Object.assign(base, {
            allowed: true,
            code: null,
            message: candidates.length === 0
                ? 'fresh install: no brain exists yet, so the default is the only answer'
                : 'only one brain exists, so the default cannot be wrong'
        });
    }
    return Object.assign(base, {
        allowed: false,
        code: 'HORCRUX_BRAIN_AMBIGUOUS',
        message: 'refused: the active brain is a GUESS - models/state.json is absent and '
            + candidates.length + ' brain(s) exist (' + candidates.slice(0, 6).join(', ') + '). '
            + 'A stone minted here would verify but describe a brain you never named. '
            + 'Name it with --brain=<name>, or accept the default on purpose with --force.'
    });
}

module.exports = { safeWriteHorcrux, createOverwriteVerdict, brainAmbiguityVerdict };
