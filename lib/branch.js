/**
 * Agent Branch Manager (v0.8.6)
 * WITH EVENT EMISSIONS - branch operations emit globally
 * Git branch workflow via provider abstraction
 *
 * Usage:
 *   const branch = require('./branch');
 *   await branch.checkout('agent-1');
 *   // do work
 *   await branch.commit('agent-1', 'Made changes');
 *   await branch.merge('agent-1');  // optional - merge to main
 *
 * Provider Support:
 *   Uses lib/remote.js for multi-git provider abstraction
 *   Supports: GitHub, GitLab, Bitbucket, self-hosted
 */

// ==================== EVENT SYSTEM ====================
let _event = null;
function _emit(event, data) {
    if (!_event) {
        try { _event = require('./event'); } catch (e) { return; }
    }
    if (_event && _event.emit) {
        _event.emit(event, data);
    }
}

// Try to use provider, fallback to CLI
const { getProvider, detectProvider: _detectProvider } = require('./remote');

let provider = null;
let useProvider = false;

function _getProvider() {
    if (!provider) {
        try {
            provider = getProvider();
            useProvider = provider.isConfigured();
        } catch (e) {
            useProvider = false;
        }
    }
    return provider;
}
const _path = require('path');
const vaf = require('./vaf');
const errors = require('./error');
// audit was CALLED throughout this module but never required — every
// CLI-path commit/checkout/merge completed its git work then crashed with
// 'audit is not defined' (same live-bug class as the vaf 1 finding).
const audit = require('./audit');

const AGENTS_DIR = 'agents';

/**
 * Working-tree status via git status --porcelain (sync, string lines).
 * (pass 80) Used by the Branch-Manager helpers below; the async status()
 * shape ({current, all, ...}) is the WRONG primitive for "which files
 * changed". Silent fallback: if git is unavailable, treat as clean.
 */
function _porcelain() {
    try {
        const out = git(['status', '--porcelain']);
        return typeof out === 'string' ? out.split('\n').filter(Boolean) : [];
    } catch (e) {
        return [];
    }
}

/**
 * Run git command (CLI fallback when provider unavailable)
 */
function git(args, options = {}) {
    const { local = false, ...execOptions } = options;
    // Use provider if configured (local-only operations still use the CLI)
    if (!local && useProvider && _getProvider()) {
        // Provider handles the operation internally
        throw new errors.VantError('Use provider methods directly', { code: errors.CODES.BRANCH_USE_PROVIDER, retryable: false });
    }

    // CLI fallback — argv-array via execFileSync, NO shell. The old
    // execSync(`git ${args.join(' ')}`) shell-interpolated every arg
    // (agent ids become branch segments; commit messages originate in
    // brain content) — the same injection class fixed in
    // bin/branch-manager.js and the connectors.
    const { execFileSync } = require('child_process');
    try {
        return execFileSync('git', args, {
            encoding: 'utf8',
            stdio: 'pipe',
            // (T1023) a deadline: a locked index or a credential prompt
            // otherwise blocks the loop forever. A caller may override it
            // through `options` (the spread is last).
            timeout: 15000,
            ...execOptions
        });
    } catch (e) {
        throw new errors.VantError('Git error: ' + e.message, { code: errors.CODES.GIT_ERROR, retryable: true });
    }
}

/**
 * Get current branch name
 */
async function currentBranch() {
    // Try provider first
    if (useProvider && _getProvider()) {
        return await _getProvider().currentBranch();
    }
    // CLI fallback
    try {
        return git(['branch', '--show-current']).trim();
    } catch (e) {
        return 'main';
    }
}

/**
 * List all branches
 */
async function listBranches() {
    // Try provider first
    if (useProvider && _getProvider()) {
        return await _getProvider().listBranches();
    }
    // CLI fallback
    try {
        const output = git(['branch', '-a']);
        return output.split('\n').map(b => b.trim()).filter(b => b);
    } catch (e) {
        return [];
    }
}

/**
 * Checkout or create branch
 * @param {string} agentId - Agent identifier
 * @param {boolean} create - Whether to create if not exists
 */
async function checkout(agentId, create = true) {
    // VAF security validation
    vaf.check(agentId, {
        type: 'string',
        name: 'agentId',
        minLength: 1,
        maxLength: 100,
        pattern: /^[a-zA-Z0-9_\-]+$/
    });

    const branchName = `${AGENTS_DIR}/${agentId}`;

    // Use provider if available
    if (useProvider && _getProvider()) {
        const provider = _getProvider();
        const existingBranches = await provider.listBranches();
        const exists = existingBranches.includes(branchName);

        if (exists || create) {
            await provider.checkout(branchName, create);

            _emit('branch:checked-out', { agentId, branchName, timestamp: Date.now() });

            audit.info(`[Branch] Checked out ${branchName}`);
            return branchName;
        }

    throw new errors.VantError('Branch ' + branchName + ' does not exist', { code: errors.CODES.BRANCH_NOT_FOUND, retryable: false });
}

    // CLI fallback. currentBranch()/listBranches() are ASYNC: without the
    // awaits `branches` was a Promise and `.some` threw "branches.some is
    // not a function" on every CLI-path checkout (vant_create_branch
    // always failed; the log printed "Current: [object Promise]").
    const current = await currentBranch();
    audit.info(`[Branch] Current: ${current}`);

    const branches = await listBranches();
    const branchExists = branches.some(b => b === branchName || b === `origin/${branchName}`);

    if (branchExists) {
        git(['checkout', branchName]);
        audit.info(`[Branch] Checked out ${branchName}`);
    } else if (create) {
        git(['checkout', '-b', branchName, 'main']);
        audit.info(`[Branch] Created and checked out ${branchName}`);
    } else {

        throw new errors.VantError('Branch ' + branchName + ' does not exist', { code: errors.CODES.BRANCH_NOT_FOUND, retryable: false });
    }

    return branchName;
}

/**
 * Commit changes with agent message
 * @param {string} agentId - Agent identifier
 * @param {string} message - Commit message
 */
async function commit(agentId, message = 'Agent update') {
    // VAF validation for commit message. allowContent:true: a commit
    // message is arbitrary TEXT stored in git history, not a command —
    // and since git() went argv-array (no shell), metacharacters in the
    // message are inert. The old strict check rejected legitimate brain
    // quotes containing ';', backticks, etc. Agent id stays strict
    // (it becomes a branch path segment).
    vaf.check(message, {
        type: 'string',
        name: 'commit message',
        maxLength: 100000,
        allowContent: true
    });
    vaf.check(agentId, {
        type: 'string',
        name: 'agentId',
        maxLength: 100
    });

    // Use provider if available
    if (useProvider && _getProvider()) {
        const provider = _getProvider();
        await provider.commit(message, { all: true });

        _emit('branch:committed', { agentId, message, timestamp: Date.now() });

        audit.info(`[Branch] Committed: ${message}`);
        return true;
    }

    // CLI fallback. currentBranch() is ASYNC - unawaited it printed
    // "[Branch] Committed on [object Promise]".
    const branch = await currentBranch();

    try {
        git(['add', '-A']);
    } catch (e) {
        audit.info('[Branch] No changes to commit');
        return null;
    }

    const status = git(['status', '--porcelain']);
    if (!status.trim()) {
        audit.info('[Branch] No changes to commit');
        return null;
    }

    // Commit with agent prefix
    const fullMessage = `[agent:${agentId}] ${message}`;
    git(['commit', '-m', fullMessage]);

    audit.info(`[Branch] Committed on ${branch}: ${message}`);
    return git(['rev-parse', 'HEAD']).trim();
}

/**
 * Push branch to remote
 * @param {string} branch - Branch name (default: current)
 */
async function push(branch = null) {
    // Resolve the target FIRST. The documented default is "current", but the
    // old order validated the empty placeholder (`branch || ''`) and refused
    // every `push()` with "branch too short: min 1" before anything resolved;
    // the fallback then pushed the literal ref "[object Promise]" because
    // currentBranch() is async and was not awaited.
    const name = branch || await currentBranch();
    vaf.check(name, {
        type: 'string',
        name: 'branch',
        maxLength: 100,
        pattern: /^[a-zA-Z0-9_\-\/]+$/
    });

    // Use provider if available
    if (useProvider && _getProvider()) {
        const provider = _getProvider();
        await provider.push(name);
        audit.info(`[Branch] Pushed ${name}`);
        return name;
    }

    // CLI fallback
    git(['push', '-u', 'origin', name]);
    audit.info(`[Branch] Pushed ${name}`);
    return name;
}

/**
 * Merge agent branch to main
 * @param {string} agentId - Agent identifier
 * @param {boolean} forcePush - Force push after merge
 */
async function merge(agentId, forcePush = false) {
    // VAF validate agentId
    vaf.check(agentId, {
        type: 'string',
        name: 'agentId',
        maxLength: 100,
        pattern: /^[a-zA-Z0-9_\-]+$/
    });

    const agentBranch = `${AGENTS_DIR}/${agentId}`;
    // currentBranch() is async: un-awaited, `current` was a Promise that
    // never equalled 'main', so a merge already ON main still forced a
    // checkout + `git pull origin main` (failing outright with no remote).
    const current = await currentBranch();

    if (current !== 'main') {
        // Switch to main first
        git(['checkout', 'main']);
        git(['pull', 'origin', 'main']);
    }

    // Merge agent branch
    try {
        git(['merge', '--no-ff', agentBranch, '-m', `Merge agent ${agentId} into main`]);
        audit.info(`[Branch] Merged ${agentBranch} to main`);
    } catch (e) {
        audit.info(`[Branch] Merge conflict - resolve manually`);
        throw e;
    }

    if (forcePush) {
        git(['push', 'origin', 'main']);
    }

    return true;
}

/**
 * Get branch status
 */
async function status() {
    // Use provider if available
    if (useProvider && _getProvider()) {
        const provider = _getProvider();
        const current = await provider.currentBranch();
        const branches = await provider.listBranches();
        const agentBranches = Array.isArray(branches) ? branches.filter(b => b.startsWith(AGENTS_DIR + '/')) : [];

        return {
            current,
            all: branches || [],
            agentBranches,
            provider: provider.getType()
        };
    }

    // CLI fallback
    const current = await currentBranch();
    const branches = await listBranches();
    const agentBranches = Array.isArray(branches) ? branches.filter(b => b.startsWith(AGENTS_DIR + '/')) : [];

    return {
        current,
        all: branches || [],
        agentBranches,
        provider: 'cli'
    };
}

/**
 * Create pull/merge request
 * @param {object} options - { source, target, title, body }
 */
async function createPR(options) {
    if (!options || !options.title) {
        throw new errors.VantError('Title required for PR', { code: errors.CODES.BRANCH_TITLE_REQUIRED, retryable: false });
    }

    // Use provider if available
    if (useProvider && _getProvider()) {
        const provider = _getProvider();
        return await provider.createPR(options);
    }

    // Fallback - use CLI (for self-hosted)
    return await push(options.source);
}

/**
 * Delete agent branch (cleanup)
 * @param {string} agentId - Agent identifier
 * @param {boolean} remote - Also delete remote
 */
async function deleteBranch(agentId, remote = false) {
    // VAF validate agentId
    vaf.check(agentId, {
        type: 'string',
        name: 'agentId',
        maxLength: 100,
        pattern: /^[a-zA-Z0-9_\-]+$/
    });

    const branchName = `${AGENTS_DIR}/${agentId}`;
    // Initialise the provider seam here: the module-level flag starts false,
    // so a delete must ask before deciding which lane owns the remote delete.
    const activeProvider = _getProvider();

    // Remote delete: provider API when configured, CLI only for CLI fallback.
    if (remote) {
        if (useProvider && activeProvider) {
            if (typeof activeProvider.deleteBranch !== 'function') {
                throw new errors.VantError(
                    'Provider ' + (typeof activeProvider.getType === 'function' ? activeProvider.getType() : 'unknown') +
                    ' does not support remote branch deletion',
                    { code: errors.CODES.NOT_IMPLEMENTED, retryable: false });
            }
            try {
                await activeProvider.deleteBranch(branchName);
                audit.info(`[Branch] Deleted remote ${branchName}`);
            } catch (e) {
                if (e && (e.code === errors.CODES.NOT_IMPLEMENTED || e.code === errors.CODES.PROVIDER_CAPABILITY_MISSING)) throw e;
                audit.info(`[Branch] No remote branch to delete`);
            }
        } else {
            try {
                git(['push', 'origin', '--delete', branchName]);
                audit.info(`[Branch] Deleted remote ${branchName}`);
            } catch (e) {
                audit.info(`[Branch] No remote branch to delete`);
            }
        }
    }

    // Local delete is always a local CLI operation, even under a provider.
    try {
        git(['branch', '-d', branchName], { local: true });
        audit.info(`[Branch] Deleted local ${branchName}`);
    } catch (e) {
        audit.info(`[Branch] No local branch to delete`);
    }
}

/**
 * Fork from another agent's branch
 * @param {string} fromAgent - Source agent
 * @param {string} toAgent - Destination agent
 */
async function fork(fromAgent, toAgent) {
    // VAF validate both agent IDs
    vaf.check(fromAgent, {
        type: 'string',
        name: 'fromAgent',
        maxLength: 100,
        pattern: /^[a-zA-Z0-9_\-]+$/
    });
    vaf.check(toAgent, {
        type: 'string',
        name: 'toAgent',
        maxLength: 100,
        pattern: /^[a-zA-Z0-9_\-]+$/
    });

    const fromBranch = `${AGENTS_DIR}/${fromAgent}`;
    const toBranch = `${AGENTS_DIR}/${toAgent}`;

    // Fetch all
    git(['fetch', 'origin']);

    // Create new branch from source
    git(['checkout', '-b', toBranch, `origin/${fromBranch}`]);
    audit.info(`[Branch] Forked ${toBranch} from ${fromBranch}`);

    return toBranch;
}

module.exports = {
    currentBranch,
    listBranches,
    checkout,
    commit,
    push,
    merge,
    status,
    deleteBranch,
    fork,
    createPR,
    // Aliases for API consistency
    switchBranch: checkout,
    getStatus: status,
    // Utility
    getProviderType: () => useProvider ? _getProvider().getType() : 'cli',

    // NEW: Branch Manager functionality
    // (pass 80) The originals treated status() as a sync STRING — status()
    // is async and returns the { current, all, ... } shape, so isDirty()
    // lied (object is always truthy) and getChangedBrains() threw
    // 's.split is not a function' on every call. Same git-sync genre as
    // bin/branch-manager.js: git status --porcelain is the actual source
    // of truth for the working tree.
    isDirty() {
        // Check if working directory has uncommitted changes
        return _porcelain().length > 0;
    },

    getChangedBrains() {
        // Get list of changed brain files (private/...)
        return _porcelain()
            .filter(line => line.includes('private/'))
            .map(line => {
                const parts = line.trim().split(/\s+/);
                const file = parts[1] || parts[2];
                return file?.replace('private/', '').replace(/\.md$/, '');
            })
            .filter(Boolean);
    },

    async autoBranch(options = {}) {
        // Auto-create branch from changed brains
        const { prefix = 'agent' } = options;
        // isDirty/getChangedBrains are methods of THIS export object, not
        // module-scope functions: the bare calls threw "isDirty is not
        // defined" on every invocation (the vant_branch_auto MCP tool
        // always errored).
        if (!module.exports.isDirty()) return null;

        const changed = module.exports.getChangedBrains();
        if (changed.length === 0) return null;

        const name = `${prefix}-${changed.join('-')}-${Date.now().toString(36)}`;
        await checkout(name);

        return name;
    },

    // Multibrain
    getBrainBranchConfig,
    setBrainBranchConfig,

    // Multibrain Stack
    getStackBranchConfigs
};

// ==================== MULTIBRAIN SUPPORT ====================

const _brainBranchConfigs = Object.create(null);

function getBrainBranchConfig() {
    const brain = require('./brain');
    const brainName = brain.getCurrentBrain();
    return Object.prototype.hasOwnProperty.call(_brainBranchConfigs, brainName)
        ? _brainBranchConfigs[brainName]
        : { current: 'main' };
}

function setBrainBranchConfig(config) {
    const brain = require('./brain');
    const brainName = brain.getCurrentBrain();
    _brainBranchConfigs[brainName] = config;
    return true;
}

// ==================== MULTIBRAIN STACK SUPPORT ====================

function getStackBranchConfigs() {
    const brain = require('./brain');
    const stack = brain.getStack();
    const results = { source: 'stack', brains: stack, byBrain: {} };

    for (const brainName of stack) {
        try {
            // Read each member in its own active context: pushBrain() is a
            // no-op for a name already on the stack.
            results.byBrain[brainName] = typeof brain.withActiveBrain === 'function'
                ? brain.withActiveBrain(brainName, () => getBrainBranchConfig())
                : getBrainBranchConfig();
        } catch (e) {
            results.byBrain[brainName] = { error: e.message };
        }
    }
    return results;
}
