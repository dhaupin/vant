/**
 * Vant Update System (v0.8.6)
 * WITH EVENT EMISSIONS - update operations emit globally
 *
 * Purpose: Check for updates, alert users, manage installation updates
 *
 * NOT: Message tracking (that's msg.js and conversation systems)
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

const _fs = require('fs');
const _path = require('path');
const _vaf = require("./vaf");
const network = require("./network");

// ==================== CONFIG ====================
const REPO_OWNER = 'dhaupin';
const REPO_NAME = 'vant';
const CURRENT_VERSION = require('../package.json').version;

// ==================== EXPORT CHECK ====================
function getVersion() {
    return CURRENT_VERSION;
}

function compareVersions(v1, v2) {
    const a = v1.replace(/^v/, '').split('.').map(Number);
    const b = v2.replace(/^v/, '').split('.');
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
        const A = a[i] || 0;
        const B = Number(b[i]) || 0;
        if (A > B) return 1;
        if (A < B) return -1;
    }
    return 0;
}

/**
 * Check current version against latest release
 */
let _lastCheckError = null;

async function checkForUpdate() {
    _lastCheckError = null;
    const release = await getLatestRelease();
    if (!release) {
        return {
            current: CURRENT_VERSION,
            latest: null,
            update: false,
            ok: false,
            error: _lastCheckError || 'no release data returned'
        };
    }

    const update = compareVersions(CURRENT_VERSION, release.tag_name) < 0;

    // EVENT: update check
    _emit('update:check', { current: CURRENT_VERSION, latest: release.tag_name, update: !!update, timestamp: Date.now() });

    return { current: CURRENT_VERSION, latest: release.tag_name, update, ok: true, error: null };
}

/**
 * Get latest release from GitHub
 */
async function getLatestRelease() {
    const url = `https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/releases/latest`;
    const headers = { 'User-Agent': 'Vant-Updater', 'Accept': 'application/vnd.github.v3+json' };

    try {
        const data = await network.fetchJson(url, { headers });
        return data;
    } catch (e) {
        _lastCheckError = e && e.message ? e.message : String(e);
        return null;
    }
}


// ==================== FRAMEWORK ====================
function getLayerStatus() {
    return {
        name: 'Update',
        type: 'update',
        version: CURRENT_VERSION,
        enabled: true,
        state: { online: network.isOnline() }
    };
}

function isOperationAllowed(op) {
    if (op === 'checkForUpdate' && !network.isOnline()) {
        return { allowed: false, reason: 'offline' };
    }
    return { allowed: true };
}

function getStatus() {
    return {
        currentVersion: CURRENT_VERSION,
        online: network.isOnline(),
        lastCheck: null  // Could track last check time
    };
}

// ==================== MULTIBRAIN STACK SUPPORT ====================

/**
 * Check for updates across all brains in the stack
 * @returns {Object} Combined update status
 */
async function getStackUpdateStatus() {
    const brain = require('./brain');
    const stack = brain.getStack();
    const results = {
        source: 'stack',
        brains: stack,
        byBrain: {}
    };

    for (const brainName of stack) {
        try {
            // checkForUpdate() is ASYNC and reads the global version, so
            // validate the brain in its own context and await without holding
            // a process-wide override across the await.
            if (typeof brain.withActiveBrain === 'function') brain.withActiveBrain(brainName, () => true);
            // checkForUpdate() is ASYNC: the sync call stored a Promise, so
            // every per-brain entry serialized to {}.
            const status = await checkForUpdate();
            results.byBrain[brainName] = status;
        } catch (e) {
            results.byBrain[brainName] = { error: e.message };
        }
    }

    return results;
}

/**
 * Get version info from all brains in the stack
 * @returns {Object} Combined versions
 */
function getStackVersions() {
    const brain = require('./brain');
    const stack = brain.getStack();
    const results = {
        source: 'stack',
        brains: stack,
        byBrain: {}
    };

    for (const brainName of stack) {
        try {
            const version = typeof brain.withActiveBrain === 'function'
                ? brain.withActiveBrain(brainName, () => getVersion())
                : getVersion();
            results.byBrain[brainName] = version;
        } catch (e) {
            results.byBrain[brainName] = { error: e.message };
        }
    }

    return results;
}

// ==================== EXPORTS ====================
module.exports = {
    // Version
    getVersion,
    compareVersions,
    CURRENT_VERSION,

    // Update checking
    checkForUpdate,
    getLatestRelease,
    getStackUpdateStatus,
    getStackVersions,

    // Framework
    getLayerStatus,
    isOperationAllowed,
    getStatus
};
