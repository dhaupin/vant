/**
 * Vant Security Layer (v0.8.6)
 * WITH EVENT EMISSIONS - security operations emit globally
 *
 * Security abstraction layer for Vant - facade/orchestrator
 * Provides: health checks, self-tests, brain security audit
 *
 * Usage:
 *   const security = require('./security');
 *
 *   // Run self tests
 *   await security.runSelfTests();
 *
 *   // Check brain for injection
 *   await security.checkBrainHealth();
 *
 *   // Verify VAF sanity
 *   await security.verifyVafSanity();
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

const stego = require('./stego');
const brain = require('./brain');
const _qos = require('./qos');
const lock = require('./brain-lock');
const { Auth } = require('./auth');
const vaf = require('./vaf');
const Encrypt = require('./encrypt');
const fs = require('fs');
const _path = require('path');
const errors = require('./error');

// (r10) Routed through the shared gate.js helper — see lib/vaf.js for the
// full rationale. The inline probe called sandbox.canRead()/canWrite() (the
// STATIC verdict) and swallowed its own refusal in `catch (e) {}`, so an
// explicit deny never fired. gate.js consults sandbox.can(), allows the
// untouched stub with one advisory, and enforces once configured.
function _checkRead() {
    const gate = require('./gate');
    const verdict = gate.checkCapability('canRead', { scope: 'security' });
    if (!verdict.allowed) {
        throw new errors.VantError('Read permission required' + gate.refusalDetail(verdict), { code: errors.CODES.STORAGE_READ_DENIED, retryable: false });
    }
}

function _checkWrite() {
    const gate = require('./gate');
    const verdict = gate.checkCapability('canWrite', { scope: 'security' });
    if (!verdict.allowed) {
        throw new errors.VantError('Write permission required' + gate.refusalDetail(verdict), { code: errors.CODES.STORAGE_WRITE_DENIED, retryable: false });
    }
}

// Resolve brain storage for the ACTIVE brain on every call. A cached singleton
// pinned the first brain's basePath forever, so a stack walk (or a brain
// switch) read the wrong tree.
function _getBrainStorage() {
    const brainMod = require('./brain');
    return require('./storage').get('brain', { basePath: brainMod.getBrainPath() });
}

/**
 * Security Class
 * Security abstraction - Layer 4 of 4 (VAF → Sandbox → QoS → Security)
 */
class Security {
    /**
     * Create security instance
     * @param {object} options - Security configuration
     */
    constructor(options = {}) {
        // Auth settings
        this.requireApiKey = options.requireApiKey || false;
        this.apiKeyHeader = options.apiKeyHeader || 'x-api-key';

        // Encryption
        this.defaultEncryption = options.defaultEncryption !== false;

        // Lock settings
        this.requireLock = options.requireLock || false;

        // State
        this._authAttempts = new Map();
        this._startTime = Date.now();
    }

    /**
     * Validate API key
     * @param {string} providedKey - API key from request
     * @param {string} expectedKey - Expected API key
     */
    validateApiKey(providedKey, expectedKey) {
        if (!this.requireApiKey) return { valid: true, reason: 'not_required' };

        if (!providedKey) {
            return { valid: false, reason: 'missing_key' };
        }

        if (providedKey !== expectedKey) {
            this._recordFailure('api_key');
            return { valid: false, reason: 'invalid_key' };
        }

        return { valid: true };
    }

    /**
     * Encrypt data
     * @param {string} data - Data to encrypt
     * @param {string} password - Encryption password
     */
    encrypt(data, password) {
        return stego.encrypt(data, password);
    }

    /**
     * Decrypt data
     * @param {Buffer} data - Encrypted data
     * @param {string} password - Decryption password
     */
    decrypt(data, password) {
        return stego.decrypt(data, password);
    }

    /**
     * Validate lock token
     * @param {string} token - Lock token
     * @param {string} agentId - Agent ID
     */
    _validateLockSync(token, agentId) {
        const status = lock.brainLockStatus();

        if (!status) {
            return { valid: false, reason: 'no_lock' };
        }

        // (lease states, 2026-12-04) A lease that EXISTS but could not be read is
        // not "no lock": `no_lock` reads as permission at the call sites below
        // this one. Name the state before the agent/token checks, which have
        // nothing to compare against when the body never parsed.
        if (status.readable === false) {
            return { valid: false, reason: status.state + (status.reason ? ': ' + status.reason : '') };
        }

        if (status.agentId !== agentId) {
            return { valid: false, reason: 'wrong_agent' };
        }

        // (round 32) brainLockStatus() redacts the ownership token, so the
        // comparison goes through the holder-side verifier instead of reading
        // it off the status surface. verifyLeaseToken re-reads the lease AND
        // re-checks the agent, so a caller that only got a redacted status can
        // still prove the token it holds is this lease's.
        if (token) {
            const verified = typeof lock.verifyLeaseToken === 'function'
                ? lock.verifyLeaseToken(agentId, token)
                : { valid: status.token === token, reason: 'invalid_token' };
            if (!verified.valid) {
                return { valid: false, reason: verified.reason === 'wrong_agent' ? 'wrong_agent' : 'invalid_token' };
            }
        }

        if (!status.valid) {
            return { valid: false, reason: 'expired' };
        }

        return { valid: true };
    }

    /**
     * Validate lock token (async public wrapper around the synchronous core).
     */
    async validateLock(token, agentId) {
        return this._validateLockSync(token, agentId);
    }

    /**
     * Get layer status
     */
    getLayerStatus() {
        return {
            name: 'Security',
            type: 'security_posture',
            enabled: true,
            config: {
                requireApiKey: this.requireApiKey,
                apiKeyHeader: this.apiKeyHeader,
                defaultEncryption: this.defaultEncryption,
                requireLock: this.requireLock
            },
            state: {
                authFailures: this._authAttempts.size,
                uptime: Date.now() - this._startTime
            }
        };
    }

    /**
     * Check if operation type is allowed
     */
    isOperationAllowed(operationType, context = {}) {
        // Check auth requirement
        if (context.requiresApiKey && !this.requireApiKey) {
            return { allowed: true, layer: 'Security' };
        }

        // Check lock requirement for writes
        if (operationType === 'write' && this.requireLock) {
            return { allowed: true, reason: 'lock_required', layer: 'Security' };
        }

        return { allowed: true, layer: 'Security' };
    }

    /**
     * Record auth failure
     */
    _recordFailure(type) {
        const key = type + '_' + Date.now();
        this._authAttempts.set(key, Date.now());

        // Cleanup old entries
        const cutoff = Date.now() - 300000;  // 5 minutes
        for (const [k, v] of this._authAttempts) {
            if (v < cutoff) this._authAttempts.delete(k);
        }
    }

    /**
     * Get status
     */
    getStatus() {
        return {
            requireApiKey: this.requireApiKey,
            defaultEncryption: this.defaultEncryption,
            requireLock: this.requireLock,
            authFailures: this._authAttempts.size
        };
    }

    /**
     * Run internal self-tests
     * Tests all security components
     */
    async runSelfTests() {
        const results = {
            timestamp: Date.now(),
            tests: []
        };

        // Test Encrypt
        try {
            const id = Encrypt.generateId();
            const hash = Encrypt.hash('test');
            const verify = Encrypt.verify('test', hash);
            results.tests.push({
                name: 'Encrypt',
                passed: verify && id.length > 0,
                details: { id, hashVerified: verify }
            });
        } catch (e) {
            results.tests.push({ name: 'Encrypt', passed: false, error: e.message });
        }

        // Test Auth
        try {
            const auth = new Auth();
            results.tests.push({ name: 'Auth', passed: auth._initialized });
        } catch (e) {
            results.tests.push({ name: 'Auth', passed: false, error: e.message });
        }

        // Test VAF (validateString)
        try {
            const r = vaf.validateString('test');
            results.tests.push({ name: 'VAF', passed: r === true });
        } catch (e) {
            results.tests.push({ name: 'VAF', passed: false, error: e.message });
        }

        // Test lock
        try {
            const status = lock.brainLockStatus();
            results.tests.push({ name: 'Lock', passed: typeof status === 'object' });
        } catch (e) {
            results.tests.push({ name: 'Lock', passed: false, error: e.message });
        }

        results.passed = results.tests.every(t => t.passed);
        return results;
    }

    /**
     * Check brain for injection patterns
     * Scans brain files for suspicious content. Synchronous core so
     * checkStackHealth can wrap each brain in brain.withActiveBrain (which
     * refuses async bodies).
     */
    _checkBrainHealthSync() {
        _checkRead();
        const brainPath = brain.getBrainPath();
        const brainDir = process.cwd() + '/' + brainPath;
        const issues = [];

        if (!fs.existsSync(brainDir)) {
            return { safe: true, issues: [], note: 'No brain directory' };
        }

        // Patterns that might indicate injection
        // Files to exclude
        const excludeFiles = ['security.md', 'errors.md', 'audit.md', 'goals.md', 'lessons.md'];

        const suspiciousPatterns = [
            /eval\s*\(/,           // eval()
            /Function\s*\(/,      // Function constructor
            /require\s*\(\s*['"]/, // dynamic require
            /child_process/,      // child_process
            /exec\s*\(/,          // exec()
            /\$ \{/,              // template injection
        ];

        const brainStorage = _getBrainStorage();
        const files = brainStorage.list('public');
        for (const file of files) {
            if (excludeFiles.includes(file)) continue;
            if (!file.endsWith('.md')) continue;

            const content = brainStorage.get('public', file);

            for (let i = 0; i < suspiciousPatterns.length; i++) {
                if (suspiciousPatterns[i].test(content)) {
                    issues.push({
                        file,
                        pattern: i,
                        severity: 'medium'
                    });
                }
            }
        }

        return {
            safe: issues.length === 0,
            issues,
            scanned: files.length
        };
    }

    /**
     * Check brain health (async public wrapper around the synchronous core).
     */
    async checkBrainHealth() {
        return this._checkBrainHealthSync();
    }

    /**
     * Verify VAF sanity
     * Checks if VAF is functioning correctly
     */
    async verifyVafSanity() {
        const results = {
            timestamp: Date.now(),
            checks: []
        };

        // Test that VAF module loaded
        try {
            results.checks.push({ name: 'module', passed: typeof vaf === 'object' });
        } catch (e) {
            results.checks.push({ name: 'module', passed: false, error: e.message });
        }

        results.sane = results.checks.every(c => c.passed);
        return results;
    }
}

/**
 * Default security instance
 */
const defaultSecurity = new Security();

module.exports = {
    // Class for custom instances
    Security,

    /**
     * Create security instance
     * @param {object} options - Custom options
     */
    create(options = {}) {
        return new Security(options);
    },

    /**
     * Validate API key
     */
    validateApiKey(providedKey, expectedKey) {
        return defaultSecurity.validateApiKey(providedKey, expectedKey);
    },

    /**
     * Encrypt data
     */
    encrypt(data, password) {
        return defaultSecurity.encrypt(data, password);
    },

    /**
     * Decrypt data
     */
    decrypt(data, password) {
        return defaultSecurity.decrypt(data, password);
    },

    /**
     * Validate lock
     */
    async validateLock(token, agentId) {
        return defaultSecurity.validateLock(token, agentId);
    },

    /**
     * Get layer status
     */
    getLayerStatus() {
        return defaultSecurity.getLayerStatus();
    },

    /**
     * Check operation allowed
     */
    isOperationAllowed(operationType, context) {
        return defaultSecurity.isOperationAllowed(operationType, context);
    },

    /**
     * Get status
     */
    getStatus() {
        return defaultSecurity.getStatus();
    },

    /**
     * Run self-tests
     */
    runSelfTests() {
        return defaultSecurity.runSelfTests();
    },

    /**
     * Check brain health
     */
    checkBrainHealth() {
        return defaultSecurity.checkBrainHealth();
    },

    /**
     * Verify VAF sanity
     */
    verifyVafSanity() {
        return defaultSecurity.verifyVafSanity();
    },

    // ==================== MULTIBRAIN STACK SUPPORT ====================

    /**
     * Check health across all brains in the stack
     * @returns {Promise<Object>} Combined health from all brains
     */
    async checkStackHealth() {
        const brain = require('./brain');
        const stack = brain.getStack();
        const results = {
            source: 'stack',
            brains: stack,
            byBrain: {},
            healthy: true
        };

        for (const brainName of stack) {
            try {
                // Each brain is read under its own in-process context. The old
                // pushBrain()/removeBrain() loop was a no-op for stacked brains,
                // so every row repeated the current brain.
                const health = brain.withActiveBrain(brainName, () => defaultSecurity._checkBrainHealthSync());
                const healthy = !!(health && health.safe === true);
                results.byBrain[brainName] = { ...(health || {}), healthy };
                if (!healthy) results.healthy = false;
            } catch (e) {
                results.byBrain[brainName] = { healthy: false, safe: false, error: e.message };
                results.healthy = false;
            }
        }

        return results;
    },

    /**
     * Validate lock across all brains in the stack
     * @param {string} token - Token to validate
     * @param {string} agentId - Agent ID
     * @returns {Object} Combined validation results
     */
    async validateStackLock(token, agentId) {
        const brain = require('./brain');
        const stack = brain.getStack();
        const results = {
            source: 'stack',
            brains: stack,
            valid: false,
            byBrain: {}
        };

        for (const brainName of stack) {
            try {
                const valid = brain.withActiveBrain(brainName, () => defaultSecurity._validateLockSync(token, agentId));
                results.byBrain[brainName] = valid;
                if (valid.valid) results.valid = true;
            } catch (e) {
                results.byBrain[brainName] = { valid: false, error: e.message };
            }
        }

        return results;
    }
};
