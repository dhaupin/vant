/**
 * Brain Branch Manager (v0.0.1)
 *
 * Auto-git-branch on brain writes with smart commits.
 * Auto-push to remote for backup.
 *
 * Usage:
 *   node bin/branch-manager.js status   # Show branch status
 *   node bin/branch-manager.js auto      # Auto-branch on dirty
 *   node bin/branch-manager.js commit  # Commit pending changes
 *   node bin/branch-manager.js push     # Push to remote
 *   node bin/branch-manager.js pr      # Create PR if divergent
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const MODELS_DIR = path.join(__dirname, '..', 'models');
const PRIVATE_BRAINS = path.join(MODELS_DIR, 'private');

const GIT_BIN = process.env.GIT_BIN || 'git';

/**
 * Run git command (QC_WAVE gap #1, labs/archives/audits/QC_WAVE.md: args-array execFileSync — no shell).
 *
 * Every argument is passed to git as a single literal argv element, so
 * metacharacters in branch names, commit messages, or revs (`;`, `&&`,
 * quotes, backticks, `$()`) are data, never shell syntax. Commit messages
 * come from brain-file content, which makes this a real injection surface,
 * not a theoretical one.
 *
 * @param {string[]} args - git arguments, one string per argv element
 * @param {Object} opts - { silent: return null instead of throwing }
 * @returns {string} trimmed stdout
 */
function git(args, opts = {}) {
    try {
        return execFileSync(GIT_BIN, args, {
            cwd: path.join(__dirname, '..'),
            encoding: 'utf8',
            ...opts
        }).trim();
    } catch (e) {
        if (opts.silent) return null;
        throw e;
    }
}

/**
 * Get current branch
 */
function getBranch() {
    return git(['rev-parse', '--abbrev-ref', 'HEAD']);
}

/**
 * Get status
 */
function getStatus() {
    return git(['status', '--porcelain']);
}

/**
 * Get current commit
 */
function getCommit() {
    try {
        return git(['rev-parse', 'HEAD']).slice(0, 7);
    } catch {
        return null;
    }
}

/**
 * Get diff from remote
 */
function getRemoteDiff() {
    return git(['diff', 'origin/main..HEAD', '--stat'], { silent: true }) ||
           git(['diff', 'origin/master..HEAD', '--stat'], { silent: true }) || '';
}

/**
 * Check if working directory is dirty
 */
function isDirty() {
    return getStatus().length > 0;
}

/**
 * Get changed brain files
 */
function getChangedBrains() {
    const status = getStatus();
    if (!status) return [];

    return status.split('\n')
        .filter(line => line.includes('private/'))
        .map(line => {
            const parts = line.trim().split(/\s+/);
            const file = parts[1] || parts[2];
            return file?.replace('private/', '').replace('.md', '');
        })
        .filter(Boolean);
}

/**
 * Create auto-branch from brain changes
 */
function autoBranch(options = {}) {
    const { prefix = 'agent' } = options;

    if (!isDirty()) {
        console.log('[branch] No changes to branch');
        return null;
    }

    const brains = getChangedBrains();
    const branchName = `${prefix}-${brains.join('-') || 'changes'}-${Date.now().toString(36)}`;

    // Create branch (args-array: branchName is a single argv element)
    git(['checkout', '-b', branchName]);

    console.log(`[branch] Created branch: ${branchName}`);
    console.log(`[branch] Changed brains: ${brains.join(', ')}`);

    return branchName;
}

/**
 * Auto-commit with smart message from brain content
 */
function autoCommit(options = {}) {
    if (!isDirty()) {
        console.log('[commit] No changes to commit');
        return null;
    }

    const brains = getChangedBrains();
    const branch = getBranch();

    // Generate commit message from first brain
    let message = `Auto-commit: ${brains.join(', ')}`;

    if (brains.length > 0) {
        const firstBrain = brains[0];
        // (R-6/O-9) brain name from git status becomes a path segment — validate
        const brainPath = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(firstBrain)
            ? path.join(PRIVATE_BRAINS, firstBrain + '.md')
            : null;
        if (brainPath && fs.existsSync(brainPath)) {
            const content = fs.readFileSync(brainPath, 'utf8');
            const firstLine = content.split('\n').find(l => l.trim() && !l.startsWith('#'));
            if (firstLine && firstLine.length < 50) {
                message = firstLine.trim().slice(0, 72);
            }
        }
    }

    git(['add', '-A']);
    // The fix that matters: message is ONE argv element. The old
    // `commit -m "${message}"` shell string let a brain file's first line
    // (quotes, ;, &&, backticks) execute arbitrary shell commands.
    git(['commit', '-m', message]);

    console.log(`[commit] Committed: ${message}`);
    console.log(`[commit] Branch: ${branch}`);

    return message;
}

/**
 * Push to remote
 */
function push(options = {}) {
    const { remote = 'origin', force = false } = options;
    const branch = getBranch();

    const flags = force ? ['-f'] : [];
    git(['push', ...flags, remote, branch]);

    console.log(`[push] Pushed ${branch} to ${remote}`);

    return { remote, branch };
}

/**
 * Create PR if divergent from main
 */
function createPR(options = {}) {
    const { title = null, body = '' } = options;
    const branch = getBranch();

    // Check if divergent
    const diff = getRemoteDiff();
    if (!diff) {
        console.log('[pr] Branch is up to date with main');
        return null;
    }

    // Auto PR title
    const prTitle = title || `Auto: ${getChangedBrains().join(', ') || branch}`;

    console.log(`[pr] Would create PR: ${prTitle}`);
    console.log(`[pr] Branch: ${branch}`);
    console.log(`[pr] Run: gh pr create --title "${prTitle}" --base main --head ${branch}`);

    return { title: prTitle, branch };
}

/**
 * Get full status
 */
function status() {
    const branch = getBranch();
    const commit = getCommit();
    const dirty = isDirty();
    const changed = getChangedBrains();
    const diff = getRemoteDiff();

    return {
        branch,
        commit,
        dirty,
        changed,
        diverged: diff.length > 0,
        diffLines: diff.split('\n').filter(Boolean).length
    };
}

// Export for tests and programmatic use (test seam)
module.exports = {
    git,
    getBranch,
    getStatus,
    getCommit,
    getRemoteDiff,
    isDirty,
    getChangedBrains,
    autoBranch,
    autoCommit,
    push,
    createPR,
    status
};

// CLI
const { rejectUnknownFlags, refuseUsage } = require('../lib/cli-args');
const branchArgs = process.argv.slice(2);
if (branchArgs.includes('-h') || branchArgs.includes('--help') || branchArgs[0] === 'help' || branchArgs.length === 0) {
    console.log(`\nBrain Branch Manager\n\nUsage:\n  vant branch status    # Show branch status\n  vant branch auto     # Auto-branch on changes\n  vant branch commit   # Auto-commit with smart msg\n  vant branch push     # Push to remote\n  vant branch pr      # Show PR command\n  vant branch diff     # Show remote diff\n`);
    process.exit(0);
}
const BR_USAGE = 'Usage: vant branch <status|auto|commit|push|pr|diff>';
const BR_HINT = 'Run `vant branch --help` for usage.';
rejectUnknownFlags(branchArgs, ['-h', '--help'], BR_USAGE, BR_HINT);
if (branchArgs.length > 1) refuseUsage('Unexpected argument: ' + branchArgs[1], BR_USAGE, BR_HINT);
if (!['status', 'auto', 'commit', 'push', 'pr', 'diff'].includes(branchArgs[0])) refuseUsage('Unknown branch command: ' + branchArgs[0], BR_USAGE, BR_HINT);
const cmd = branchArgs[0];

(async () => {
    try {
        switch (cmd) {
            case 'status': {
                const s = status();
                console.log(`
Branch Manager Status
--------------------
Branch:    ${s.branch}
Commit:    ${s.commit}
Dirty:    ${s.dirty}
Changed:  ${s.changed.join(', ') || 'none'}
Diverged:  ${s.diverged} (${s.diffLines} files)
                `);
                break;
            }
            case 'auto': {
                autoBranch();
                break;
            }
            case 'commit': {
                autoCommit();
                break;
            }
            case 'push': {
                push();
                break;
            }
            case 'pr': {
                createPR();
                break;
            }
            case 'diff': {
                const diff = getRemoteDiff() || 'No diff';
                console.log(diff);
                break;
            }
            default:
                console.log(`
Brain Branch Manager

Usage:
  vant branch status    # Show branch status
  vant branch auto     # Auto-branch on changes
  vant branch commit   # Auto-commit with smart msg
  vant branch push     # Push to remote
  vant branch pr      # Show PR command
  vant branch diff     # Show remote diff
                `);
                // (T1027) a refusal must not answer 0 (help still may).
                const asked = (process.argv.slice(2)[0] || '').toLowerCase();
                if (!['-h', '--help', 'help', ''].includes(asked)) process.exit(2);
        }
    } catch (e) {
        console.error('[branch] Error:', e.message);
        process.exit(1);
    }
})();
// @lib: lib/branch.js available: branch.status(), branch.commit(), branch.push()
// Use: const branch = require('./lib/branch');
