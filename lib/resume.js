'use strict';

/**
 * The resume contract (vant#792 requirement 4).
 *
 * A brain is a point-in-time copy, and a point-in-time copy is only usable if
 * the next agent knows what to read first and what it must re-derive rather
 * than trust. Tonight that order lived in one agent's head; the next agent
 * chooses differently and continuity becomes archaeology.
 *
 * So the order is in the runtime, not in each repo:
 *
 *   identity -> start -> goals -> lessons -> preferences/errors -> state -> proof
 *
 * and the contract says out loud which parts are memory (read them) and which
 * are claims (check them). The proof step is the stone: if it does not verify,
 * the agent is resuming from a hope and the contract says so.
 */

const path = require('path');
const primitives = require('./primitives');
const brain = require('./brain');
const errors = require('./error');
const stateStore = require('./state-store');

const READS = [
    { id: 'identity', file: 'identity.md', why: 'who you are and what you can do' },
    { id: 'start', file: 'start.md', why: 'where to begin' },
    { id: 'goals', file: 'goals.md', why: 'what is open' },
    { id: 'lessons', file: 'lessons.md', why: 'what bit whom' },
    { id: 'preferences', file: 'preferences.md', why: 'how this install likes to work' },
    { id: 'errors', file: 'errors.md', why: 'mistakes not to repeat' }
];

const RE_DERIVE = [
    { id: 'git', what: 'HEAD, branch and the diff since the stone', how: 'git log --oneline -5; vant horcrux drift <stone>' },
    { id: 'wall', what: 'that the tests actually pass', how: 'node tests/run-all.js' },
    { id: 'tasks', what: 'the open ledger rows, not the brain\'s memory of them', how: 'creadev-tasks list labs/tasks --status todo' }
];

const NEVER_TRUST = [
    'a stone that has never been verified: run vant horcrux verify <stone>',
    'a green claim with no run behind it: run the wall',
    'a file path remembered from a previous session: check it exists'
];

/**
 * A brain name becomes a path segment, so it is validated before it is joined.
 * `vant resume --brain ../../etc` used to resolve `models/private/../../etc`
 * and grade a directory outside the tree, reporting what it found there.
 */
function assertBrainName(name) {
    if (name === undefined || name === null || name === '') return;
    const valid = typeof brain.isValidBrainName === 'function'
        ? brain.isValidBrainName(name)
        : /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(String(name)) && !String(name).includes('..');
    if (!valid) {
        throw new errors.VantError(
            'invalid brain name: ' + JSON.stringify(name)
            + ' (a brain name is one path segment: a letter or digit first, then [A-Za-z0-9._-], at most 64 chars, no slashes, no "..")',
            { code: 'RESUME_BRAIN_INVALID' }
        );
    }
}

function brainDirsFor(name) {
    assertBrainName(name);
    const dirs = typeof brain.brainDirs === 'function' ? brain.brainDirs() : { private: [], public: [] };
    const active = stateStore.currentBrain();
    const isPrivate = (dirs.private || []).includes(name) || !(dirs.public || []).includes(name);
    // getBrainPath()/getPublicPath() already answer `<root>/<active>`, so only a
    // brain that is NOT active needs its own segment.
    const priv = name === active
        ? (isPrivate ? brain.getBrainPath() : path.join('models/private', name))
        : path.join('models/private', name);
    const pub = name === active
        ? (!isPrivate ? brain.getPublicPath() : path.join('models/public', name))
        : path.join('models/public', name);
    return { private: priv, public: pub };
}

/**
 * Dual-mode read order: the brain's own copy wins, the public template is the
 * fallback. Absence and unreadability are different answers: a file that exists
 * behind a permission error is not a missing file, and a contract that calls it
 * missing sends the agent to re-create something it cannot overwrite.
 */
function resolveRead(name, file) {
    const dirs = brainDirsFor(name);
    let lastError = null;
    for (const [source, dir] of [['private', dirs.private], ['public', dirs.public]]) {
        const p = path.join(dir, file);
        try {
            const body = primitives.readFileSync(p, 'utf8');
            return { path: p, source, bytes: Buffer.byteLength(body, 'utf8'), exists: true, code: null };
        } catch (e) {
            if (e && e.code !== 'ENOENT') lastError = { source, path: p, code: e.code || 'EUNREADABLE' };
        }
    }
    return {
        path: (lastError && lastError.path) || path.join(dirs.private, file),
        source: null, bytes: 0, exists: false,
        code: lastError ? lastError.code : null
    };
}

/**
 * A stone, not any file that happens to be a .json: a candidate is an
 * image under a boot/ or horcrux/ dir, or a file whose head declares the
 * `vant-horcrux` type. A brain's `.citations.json` is not a proof of anything.
 */
function looksLikeStone(filePath, name) {
    const lower = name.toLowerCase();
    const inStoneDir = /(^|\/)(boot|horcrux)(\/|$)/i.test(filePath);
    if (/\.(svg|png)$/i.test(lower)) return inStoneDir;
    if (!/\.json$/i.test(lower)) return false;
    try {
        const head = String(primitives.readFileSync(filePath, 'utf8')).slice(0, 4096);
        return /"type"\s*:\s*"vant-horcrux(?:-encrypted)?"/.test(head) || inStoneDir;
    } catch (_e) {
        return false;
    }
}

/** Stones in a brain, canonical first: `boot/` (or `horcrux/`) wins, then the root. */
function stoneCandidates(dir) {
    const found = [];
    const visit = (d, depth) => {
        if (depth > 3) return;
        for (const entry of primitives.readdirSync(d, { withFileTypes: true })) {
            const p = path.join(d, entry.name);
            if (looksLikeStone(p, entry.name)) {
                found.push({ path: p, rank: /(^|\/)(boot|horcrux)(\/|$)/i.test(p) ? 0 : 1, name: entry.name });
            } else if (entry.isDirectory()) {
                visit(p, depth + 1);
            }
        }
    };
    visit(dir, 0);
    return found.sort((a, b) => (a.rank - b.rank) || a.name.localeCompare(b.name));
}

/**
 * Images at the brain root that are not stones by the boot convention. They are
 * reported, never graded: a decorative SVG must not fail a gate, and an
 * operator who keeps a stone at the root must not be told there is none.
 */
function stoneCandidatesSkipped(dir) {
    const out = [];
    for (const entry of primitives.readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        if (!/\.(svg|png)$/i.test(entry.name)) continue;
        if (looksLikeStone(path.join(dir, entry.name), entry.name)) continue;
        out.push({
            path: path.join(dir, entry.name),
            reason: 'an image outside boot/ (the boot convention is boot/<agent>-p_<pw>.svg): not graded as a stone'
        });
    }
    return out;
}

/**
 * Resolve the contract for a brain (default: the active one).
 *
 * `verify` is injectable so the contract can be graded without a real stone;
 * by default it is `horcrux-verify.verifyStone`.
 */
function contract(opts = {}) {
    const name = opts.brain || stateStore.currentBrain();
    const dirs = brainDirsFor(name);
    const dir = dirs.private;
    const reads = READS.map((r, i) => {
        const resolved = resolveRead(name, r.file);
        return { order: i + 1, id: r.id, label: r.file, why: r.why, ...resolved };
    });

    let stateFiles = 0;
    try {
        stateFiles = primitives.readdirSync(path.join(dir, 'state')).filter((f) => String(f).endsWith('.json')).length;
    } catch (_e) { stateFiles = 0; }

    const candidates = stoneCandidates(dir).concat(stoneCandidates(dirs.public));
    const stone = candidates.length ? candidates[0] : null;
    let proof;
    if (!stone) {
        proof = { status: 'none', path: null, detail: 'no stone in this brain: continuity is a hope, not a proof' };
    } else {
        // The boot convention (`<agent>-p_<pw>.svg`) resolves the password the
        // same way `vant horcrux verify` does, so a stock install can grade its
        // own boot stone without an env var.
        let password = opts.password || null;
        if (!password) {
            try {
                const secret = require('./secret');
                password = secret.resolveFilenamePassword ? secret.resolveFilenamePassword(stone.path) : null;
            } catch (_e) { password = null; }
        }
        const verify = opts.verify || ((p) => require('./horcrux-verify').verifyStone(p, { password }));
        let v;
        try { v = verify(stone.path) || {}; } catch (e) { v = { status: 'unreadable', error: e.message }; }
        const status = v.status === 'verified' ? 'verified'
            : v.status === 'unclaimed' ? 'unclaimed'
                : v.status === 'mismatch' ? 'mismatch' : 'unreadable';
        proof = {
            status,
            path: stone.path,
            // The stone's own recorded timestamp, not the file mtime: a copy,
            // a restore or a checkout rewrites mtime, and the receipt has to
            // say when the stone was MINTED. (The field was read from a
            // candidate property the collector never set, so it was always null.)
            minted: v.timestamp || null,
            brains: v.brains === undefined ? null : v.brains,
            detail: status === 'verified' ? 'the plaintext matches the claim recorded at create'
                : status === 'unclaimed' ? 'minted before the claim existed: nothing to compare, not a pass'
                    : status === 'mismatch' ? 'the stone moved under its claim: do not trust this copy'
                        : 'the stone could not be read: ' + (v.error || 'unknown')
                            + (/password/i.test(v.error || '') ? ' (set VANT_BRAIN_PASSWORD, or name the stone p_<pw>.svg)' : '')
        };
    }

    const missing = reads.filter((r) => !r.exists && !r.code).map((r) => r.label);
    const unreadable = reads.filter((r) => !r.exists && r.code)
        .map((r) => ({ label: r.label, code: r.code, path: r.path }));
    // An image at the brain root is not a boot stone (the boot convention puts
    // `<agent>-p_<pw>.svg` under boot/), so it is not graded. It is still
    // REPORTED: "no stone in this brain" beside a brain.svg is a lie of omission.
    const notGraded = stoneCandidatesSkipped(dirs.private);
    return {
        brain: name,
        dir,
        reads,
        stateFiles,
        proof,
        reDerive: RE_DERIVE,
        neverTrust: NEVER_TRUST,
        missing,
        unreadable,
        notGraded,
        // A contract that only prints is a poster. `ok` is the graded form:
        // every canonical read present and readable, and the proof verified.
        ok: missing.length === 0 && unreadable.length === 0 && proof.status === 'verified'
    };
}

module.exports = { contract, READS, RE_DERIVE, NEVER_TRUST, brainDirsFor, resolveRead, looksLikeStone };
