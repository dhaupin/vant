'use strict';

/**
 * Stone drift (vant#792 requirement 3).
 *
 * A stone is point-in-time by construction, and that is honest and useless on
 * its own: nothing in it tells you the tree has moved 40 commits since, or that
 * a version bump shipped without a re-seal. So the stone records the state it
 * describes (`repo`, `commit`, `branch`, `version`) and this module compares it
 * to the tree that is reading it.
 *
 *   current     - same repo, same commit, same version (nothing to do)
 *   drifted     - the tree moved: commits behind, a version bump, or both
 *   foreign     - the stone describes a DIFFERENT repo (not drift, wrong stone)
 *   unclaimed   - minted before the state was recorded; nothing to compare
 *   unreadable  - not a stone, wrong password, or absent
 *
 * A gate that can only answer "current" is not a gate, and one that answers
 * "drifted" for every stone ever minted is noise. `maxBehind` is the operator's
 * tolerance (0 = a stone must be at HEAD), and a version bump always fails
 * because that is the "shipped without a re-seal" case the issue names.
 */

const childProcess = require('child_process');
const verify = require('./horcrux-verify');

const GIT_TIMEOUT = 4000;

function git(args, root) {
    try {
        const out = childProcess.execFileSync('git', args, {
            cwd: root,
            encoding: 'utf8',
            timeout: GIT_TIMEOUT,
            stdio: ['ignore', 'pipe', 'ignore']
        });
        return String(out || '').trim();
    } catch (_e) {
        return null;
    }
}

/** The live state a stone would record today. Every field may be null. */
function gitState(root = process.cwd()) {
    let version = null;
    try { version = require('./version'); } catch (_e) { version = null; }
    const commit = git(['rev-parse', 'HEAD'], root);
    const branch = git(['rev-parse', '--abbrev-ref', 'HEAD'], root);
    let repo = git(['config', '--get', 'remote.origin.url'], root);
    if (repo) {
        // The URL is a credential carrier: `https://<token>@host/owner/repo`
        // must never enter a stone (vant#792 req 5's rule, applied here too).
        // The userinfo may be EMPTY (`https://@host/...` is what a scrubbed
        // remote looks like, and what an unset token leaves behind), so the
        // strip is `*`, not `+`: an `@` in the receipt is a receipt of nothing.
        repo = repo.replace(/\/\/[^@/]*@/, '//');
    }
    return {
        repo: repo || null,
        commit: commit || null,
        branch: branch && branch !== 'HEAD' ? branch : null,
        version: version || null
    };
}

/** `git@host:owner/repo.git`, `https://tok@host/owner/repo` and `ssh://host/owner/repo` are one repo. */
function normaliseRepo(url) {
    if (!url) return null;
    let out = String(url).trim();
    out = out.replace(/\/\/[^@/]*@/, '//');
    out = out.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, '');
    out = out.replace(/^[^@/]*@/, '');
    out = out.replace(/^([^/:]+):(?!\/)/, '$1/');
    return out.replace(/\.git$/, '').replace(/\/+$/, '').toLowerCase();
}

/**
 * Compare a stone's recorded state to the tree.
 *
 * @param {string} stonePath
 * @param {Object} options - { password, root, maxBehind, state }
 * @returns {{status: string, code?: string, recorded: Object|null, live: Object,
 *            behind: number|null, diverged: boolean, reasons: string[], error?: string}}
 */
function driftStone(stonePath, options = {}) {
    const root = options.root || process.cwd();
    const live = gitState(root);

    let recorded = options.state || null;
    if (!recorded) {
        const read = verify.readStone(stonePath, options);
        if (!read.ok) {
            return {
                status: 'unreadable', code: read.code || 'HORCRUX_UNREADABLE',
                recorded: null, live, behind: null, diverged: false, reasons: [],
                error: read.error || 'not a stone'
            };
        }
        recorded = (read.wrapper && read.wrapper.state) || null;
    }

    if (!recorded || (!recorded.commit && !recorded.version && !recorded.repo)) {
        return {
            status: 'unclaimed', code: 'HORCRUX_UNCLAIMED',
            recorded: recorded || null, live, behind: null, diverged: false,
            reasons: ['the stone records no repo/commit/version, so there is nothing to compare'],
            error: null
        };
    }

    // Nothing to compare is never a pass: a tree with no readable git state
    // (not a repo, no git binary, a sandbox copy) cannot confirm a stone, so it
    // must not answer `current`. The crashtest pack found this by running the
    // gate outside a checkout, where a foreign stone read `current`.
    const comparable = (recorded.commit && live.commit)
        || (recorded.version && live.version)
        || (recorded.repo && live.repo);
    if (!comparable) {
        return {
            status: 'unknown', code: 'HORCRUX_DRIFT_UNKNOWN',
            recorded, live, behind: null, diverged: false,
            reasons: ['this tree has no readable git state (repo/commit/version), so the stone cannot be compared'],
            error: null
        };
    }

    const reasons = [];
    if (recorded.repo && live.repo && normaliseRepo(recorded.repo) !== normaliseRepo(live.repo)) {
        return {
            status: 'foreign', code: 'HORCRUX_FOREIGN_STONE',
            recorded, live, behind: null, diverged: false,
            reasons: ['the stone describes ' + recorded.repo + ', this tree is ' + live.repo],
            error: null
        };
    }

    let behind = null;
    let diverged = false;
    if (recorded.commit && live.commit) {
        if (recorded.commit === live.commit) {
            behind = 0;
        } else {
            const isAncestor = git(['merge-base', '--is-ancestor', recorded.commit, 'HEAD'], root);
            const count = git(['rev-list', '--count', recorded.commit + '..HEAD'], root);
            const parsed = count === null ? NaN : parseInt(count, 10);
            if (Number.isFinite(parsed)) behind = parsed;
            // A null answer from merge-base means "not an ancestor" OR "git
            // failed". Distinguish: a resolvable commit that is not an ancestor
            // is a divergence; an unresolvable one is simply unknown.
            const known = git(['cat-file', '-e', recorded.commit + '^{commit}'], root) !== null;
            if (known && behind !== null && behind > 0 && isAncestor === null) diverged = true;
        }
    }

    const maxBehind = Number.isFinite(options.maxBehind) ? options.maxBehind : 0;
    if (behind === null && recorded.commit && live.commit) {
        reasons.push('the recorded commit is not in this history');
    } else if (behind !== null && behind > maxBehind) {
        reasons.push(behind + ' commit(s) behind HEAD');
    }
    if (diverged) reasons.push('the recorded commit is not an ancestor of HEAD');
    if (recorded.version && live.version && String(recorded.version) !== String(live.version)) {
        reasons.push('version ' + recorded.version + ' -> ' + live.version + ' without a re-seal');
    }

    if (!reasons.length) {
        return { status: 'current', code: null, recorded, live, behind, diverged, reasons, error: null };
    }
    return {
        status: 'drifted',
        code: 'HORCRUX_DRIFT',
        recorded, live, behind, diverged, reasons, error: null
    };
}

module.exports = { driftStone, gitState, normaliseRepo };
