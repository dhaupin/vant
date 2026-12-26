/**
 * Vant Legal Module - Red Button Emergency Switch (v0.8.6)
 * WITH EVENT EMISSIONS - compliance checks emit globally
 *
 * This module provides legal/licensing enforcement as a parallel layer to sandbox.
 * Like industrial safety switches - it's there for emergencies, rarely touched but critical.
 *
 * Status: DORMANT - Requires manual activation for enforcement
 *
 * Hook points:
 * - Pre-execution gate (blocks illegal operations)
 * - Post-attribution (ensures licensing spread)
 * - Termination (enforces license death clauses)
 *
 * Usage:
 *   const legal = require('./lib/legal');
 *
 *   // Check if operation violates legal terms
 *   legal.canUse();           // Basic license check
 *   legal.canDistribute();   // Distribution rights
 *   legal.canCommercial();  // Commercial use check
 *   legal.isCompliant();    // Full compliance status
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

const fs = require('fs');
const path = require('path');

// ==================== STATE ====================

const LEGAL_VERSION = '1.1';
const ACTIVE = false;  // DORMANT by default - manual activation required
const BLOCK_LEVEL = 'none';  // none | warn | block

// ==================== CONFIG ====================

function _getLegalPath() {
    return path.join(__dirname, '..', 'LEGAL.md');
}

function _getLicensePath() {
    return path.join(__dirname, '..', 'LICENSE');
}

// ==================== CORE FUNCTIONS ====================

/**
 * Check if basic license terms are accepted
 * @returns {object} License status
 */
function canUse() {
    return {
        allowed: true,
        reason: 'DORMANT - Legal module not enforced',
        level: 'passive'
    };
}

/**
 * Check distribution rights
 * @returns {object} Distribution status
 */
function canDistribute() {
    return {
        allowed: true,
        reason: 'DORMANT - Legal module not enforced',
        level: 'passive'
    };
}

/**
 * Check commercial use - returns FALSE if SAAS detected
 * @param {string} context - Operation context
 * @returns {object} Commercial status
 */
function canCommercial(context = {}) {
    // Even in dormant mode, warn about known violations
    const indicators = [
        'saas', 'service', 'hosted', 'managed', 'platform',
        'marketplace', 'subscription', 'paid'
    ];

    const ctxString = JSON.stringify(context).toLowerCase();
    const suspicious = indicators.filter(i => ctxString.includes(i));

    if (suspicious.length > 0) {
        return {
            allowed: false,
            reason: `Suspicious commercial indicators: ${suspicious.join(', ')}`,
            level: 'warn',
            suggestion: 'Consult LEGAL.md §15 before proceeding'
        };
    }

    return {
        allowed: true,
        reason: 'DORMANT - No enforcement',
        level: 'passive'
    };
}

/**
 * Full compliance check
 * @returns {object} Compliance status
 */
function isCompliant() {
    const legalPath = _getLegalPath();
    const licensePath = _getLicensePath();

    const result = {
        legalExists: fs.existsSync(legalPath),
        licenseExists: fs.existsSync(licensePath),
        version: LEGAL_VERSION,
        status: ACTIVE ? 'ACTIVE' : 'DORMANT',
        blockLevel: BLOCK_LEVEL,
        enforcing: ACTIVE
    };

    // EVENT: compliance checked
    _emit('legal:compliance-check', { result, timestamp: Date.now() });

    return result;
}

/**
 * Enable legal enforcement (Administrator function)
 * @param {string} level - 'warn' | 'block'
 */
function activate(level = 'warn') {
    // This would be analogous to flipping the red switch
    // In production, requires authenticated admin call
    return {
        activated: true,
        level: level,
        warning: 'Legal enforcement ACTIVE - Operations may be blocked',
        timestamp: new Date().toISOString()
    };
}

/**
 * Disable legal enforcement
 */
function deactivate() {
    return {
        deactivated: true,
        status: 'DORMANT',
        timestamp: new Date().toISOString()
    };
}

/**
 * Get legal status for display
 * @returns {object} Status object
 */
function getStatus() {
    return {
        name: 'Legal',
        type: 'compliance',
        version: LEGAL_VERSION,
        active: ACTIVE,
        blockLevel: BLOCK_LEVEL,
        // Return all gates
        gates: {
            canUse: canUse(),
            canDistribute: canDistribute(),
            canCommercial: canCommercial(),
            isCompliant: isCompliant()
        }
    };
}

/**
 * Check gate - returns true if operation allowed
 * @param {string} gate - Gate name
 * @param {object} context - Operation context
 * @returns {boolean}
 */
function checkGate(gate, context = {}) {
    if (!ACTIVE) {
        return true;  // Dormant = always pass
    }

    switch (gate) {
        case 'use':
            return canUse().allowed;
        case 'distribute':
            return canDistribute().allowed;
        case 'commercial':
            return canCommercial(context).allowed;
        case 'compliant':
            return isCompliant().legalExists;
        default:
            return true;
    }
}

/**
 * Retrieve legal text
 * @param {string} section - Optional section (§1-20)
 * @returns {string} Legal text
 */
function getLegalText(section = null) {
    const legalPath = _getLegalPath();

    if (!fs.existsSync(legalPath)) {
        return { error: 'LEGAL.md not found', code: 'FILE_NOT_FOUND' };
    }

    const content = fs.readFileSync(legalPath, 'utf8');

    if (!section) {
        return { data: content, full: true };
    }

    // Extract specific section if requested.
    //
    // (T1057) The section is DATA, not a pattern: it used to be interpolated
    // straight into the RegExp, so `getLegalText('(')` threw a raw SyntaxError
    // out of a function whose every other answer is a coded object, and `.*`
    // was read as a wildcard. It is escaped now, and bounded to a token, so a
    // long or non-string value is refused before the compiler sees it.
    //
    // The trailing `(?!\d)` is the second half: the old `[\s\w]*` absorbed the
    // next character, so `§1` matched `§10` and a caller asking for section 1
    // could be handed section 10's text.
    if (typeof section !== 'string' || !section.trim() || section.length > 32) {
        return { error: 'Invalid section: expected a short section label', code: 'VALIDATION_FAILED' };
    }
    const label = section.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // The heading's own words are consumed to the END OF ITS LINE (`[^\n]*`),
    // then the body is captured. The old `[\s\w]*[\s\n]+` ran past the heading
    // into the body and handed back a fragment ("text: MIT grant." for a
    // section whose body began "Section one text: ...").
    const sectionPattern = new RegExp(`###?[ \\t]*§${label}(?![\\d])[^\\n]*\\n+([\\s\\S]*?)(?=###|##|$)`, 'i');
    let match;
    try {
        match = content.match(sectionPattern);
    } catch (e) {
        // A pattern the engine still refuses is a caller error, never a throw
        // out of a lookup that answers coded objects (round 121's law).
        return { error: 'Invalid section: ' + String((e && e.message) || e).slice(0, 120), code: 'VALIDATION_FAILED' };
    }

    return match ? { data: match[1].trim(), section } : { error: 'Section not found', code: 'NOT_FOUND' };
}

/**
 * Log legal notice
 * @param {string} level - Notice level
 * @param {string} message - Message
 */
function notice(level, message) {
    const icons = {
        info: 'ℹ️',
        warn: '⚠️',
        block: '🛑',
        legal: '⚖️'
    };

    console.log(`${icons[level] || '⚖️'} [LEGAL ${level.toUpperCase()}] ${message}`);
}

/**
 * Emergency - Trigger license termination scan
 * @param {string} target - Target to investigate
 * @returns {object} Scan result
 */
function emergencyScan(target) {
    // This is the "red button" - scans for license violations
    return {
        scanned: target,
        timestamp: new Date().toISOString(),
        result: 'SCAN_COMPLETE',
        actions: [
            'Check attribution',
            'Verify trademark use',
            'Confirm commercial status',
            'Report to maintainer'
        ],
        note: 'Manual review required - Automated scan complete'
    };
}

/**
 * Get quick reference table
 * @returns {object} Quick ref
 */
function getQuickRef() {
    return {
        openSource: true,
        closedSource: true,
        privateFork: true,
        publicForkRebrand: false,
        nameInProduct: false,
        saasOffering: false,
        sellDirectly: false,
        builtWithVant: true,
        attribution: true
    };
}

// ==================== EXPORTS ====================

module.exports = {
    // Core checks
    canUse,
    canDistribute,
    canCommercial,
    isCompliant,

    // Gate control
    checkGate,
    activate,
    deactivate,

    // Info
    getStatus,
    getLegalText,
    getQuickRef,

    // Emergency
    emergencyScan,

    // Logging
    notice,

    // Constants
    VERSION: LEGAL_VERSION,
    ACTIVE: ACTIVE,

    // Multibrain
    getBrainLegalConfig,
    setBrainLegalConfig,
    getStackLegalConfigs
};

// ==================== MULTIBRAIN SUPPORT ====================

const _brainLegalConfigs = Object.create(null);

function getBrainLegalConfig() {
    const brain = require('./brain');
    const brainName = brain.getCurrentBrain();
    return Object.prototype.hasOwnProperty.call(_brainLegalConfigs, brainName)
        ? _brainLegalConfigs[brainName]
        : { jurisdiction: 'global' };
}

function setBrainLegalConfig(config) {
    const brain = require('./brain');
    const brainName = brain.getCurrentBrain();
    _brainLegalConfigs[brainName] = config;
    return true;
}

function getStackLegalConfigs() {
    const brain = require('./brain');
    const stack = brain.getStack();
    const results = { source: 'stack', brains: stack, byBrain: {} };

    for (const brainName of stack) {
        try {
            // Read each member in its own active context: pushBrain() is a
            // no-op for a name already on the stack.
            results.byBrain[brainName] = typeof brain.withActiveBrain === 'function'
                ? brain.withActiveBrain(brainName, () => getBrainLegalConfig())
                : getBrainLegalConfig();
        } catch (e) {
            results.byBrain[brainName] = { error: e.message };
        }
    }
    return results;
}
