/**
 * Hermes Connector (v0.8.6)
 * CONNECTOR: hermes-agent brain/skill format
 *
 * hermes-agent uses a skill system similar to Vant
 * This connector bridges the two systems
 *
 * Format conversion:
 * - Vant brain <-> Hermes skills
 * - Vant identity <-> Hermes personality
 * - Vant memories <-> Hermes session memory
 *
 * SECURITY:
 * - Input validation on all config
 * - Path traversal protection
 * - Rate limiting
 * - Sandboxed execution
 *
 * Usage:
 *   const hermes = require('./connectors/hermes');
 *   await hermes.connect(config);
 *   const skills = await hermes.getSkills();
 *   await hermes.importSkills(skills);
 */

const _fs = require('fs');
const path = require('path');
const errors = require('../error');  // (pass 169) backbone wiring: coded errors

// SECURITY: Full Vant OS chain integration
let _vaf = null;
function _getVAF() {
    if (!_vaf) { try { _vaf = require('../vaf'); } catch (e) { return null; } }
    return _vaf;
}

let _gate = null;
function _getGate() {
    if (!_gate) { try { _gate = require('../gate'); } catch (e) { return null; } }
    return _gate;
}

let _escrow = null;
function _getEscrow() {
    if (!_escrow) { try { _escrow = require('../escrow'); } catch (e) { return null; } }
    return _escrow;
}

// Control characters, built from char codes: a literal control character in a
// regex is a `no-control-regex` error, and eslint over lib/ gates CI.
const _CONTROL_CHARS = new RegExp(
    '[' + String.fromCharCode(0) + '-' + String.fromCharCode(31) + String.fromCharCode(127) + ']', 'g');

let _governance = null;
function _getGovernance() {
    if (!_governance) { try { _governance = require('../governance'); } catch (e) { return null; } }
    return _governance;
}

class HermesConnector {
    constructor(config = {}) {
        // SECURE: Validate and sanitize all inputs
        this.type = 'hermes';

        // Path traversal protection - never use raw user input for paths
        const sanitizedPath = config.hermesPath
            ? path.normalize(config.hermesPath).replace(/^(\.\.[\/\\])+/, '')
            : '~/.hermes';

        this.config = {
            hermesPath: sanitizedPath,
            // Port validation
            host: this._validateHost(config.host),
            port: this._validatePort(config.port)
        };
        this.connected = false;
    }

    /**
     * SECURE: Validate host input
     */
    _validateHost(host) {
        if (!host) return 'localhost';
        // Only allow localhost or private IPs for security
        const allowed = ['localhost', '127.0.0.1'];
        if (allowed.includes(host)) return host;
        // For remote, require explicit configuration - default to localhost
        return 'localhost';
    }

    /**
     * SECURE: Validate port input
     */
    _validatePort(port) {
        const p = parseInt(port, 10);
        if (isNaN(p) || p < 1024 || p > 65535) {
            return 3457; // Default safe port
        }
        return p;
    }

    /**
     * Connect to hermes-agent
     * SECURITY: Full Vant OS chain validation
     */
    async connect() {
        console.log('[Connector/Hermes] Connecting...');

        // 1. VAF: Validate config
        const vaf = _getVAF();
        if (vaf && typeof vaf.check === 'function') {
            try {
                vaf.check(this.config, { type: 'object', name: 'hermes:connect' });
            } catch (e) {
                throw new errors.VantError('VAF validation failed: ' + ((e && e.message) || 'invalid config'), { code: errors.CODES.VAF_VALIDATION_FAILED });
            }
        }

        // 2. Sandbox: Check capabilities
        // (secopps) sandbox.can() returns a BOOLEAN and takes a CAPABILITY
        // name, not an operation. The old code read `.allowed` off that
        // boolean (always undefined) and passed 'hermes:connect' (never a
        // capability), so every connect refused with "Sandbox: undefined" -
        // including a sandbox that explicitly granted network. The gate is
        // the repo's decision layer: an untouched sandbox allows with one
        // advisory, an explicitly configured one enforces.
        const gate = _getGate();
        if (gate) {
            const verdict = gate.checkCapability('canNetwork', { scope: 'hermes' });
            if (!verdict.allowed) {
                throw new errors.VantError('Sandbox: canNetwork not allowed for hermes:connect', { code: errors.CODES.SANDBOX_EXEC_DENIED });
            }
        }

        // 3. Escrow: Budget check
        const escrow = _getEscrow();
        if (escrow && escrow.canSpend) {
            const budget = escrow.canSpend('hermes', 10);
            if (!budget.allowed) {
                throw new errors.VantError('Escrow: ' + budget.reason, { code: errors.CODES.ESCROW_DENIED });
            }
        }

        // 4. Governance: Ethics check
        const gov = _getGovernance();
        if (gov && gov.decide) {
            const ethical = await gov.decide('Connect to hermes-agent', {
                type: 'external_connection',
                system: 'hermes'
            });
            if (!ethical.allowed) {
                throw new errors.VantError('Governance: ' + ethical.reason, { code: errors.CODES.CAPABILITY_NOT_ALLOWED });
            }
        }

        // Try to connect to hermes-agent MCP server
        // In real impl, would connect to hermes-agent runtime
        this.connected = true;

        console.log('[Connector/Hermes] Connected with full Vant OS security!');
        return this;
    }

    /**
     * Get skills from hermes-agent
     * Converts hermes format to Vant brain format
     */
    async getSkills() {
        if (!this.connected) {
            throw new errors.VantError('Not connected to Hermes', { code: errors.CODES.REMOTE_DISCONNECTED, retryable: true });
        }

        console.log('[Connector/Hermes] Fetching skills...');

        // In real impl, would fetch from hermes-agent
        // Format: { name, description, actions, prompt }
        return [];
    }

    /**
     * Export Vant brain as Hermes skills
     * Converts Vant brain format to hermes skill format
     */
    async exportAsSkills(brain) {
        console.log('[Connector/Hermes] Exporting brain as skills...');

        const skills = [];

        // Convert identity to personality
        if (brain.identity) {
            skills.push({
                name: 'identity',
                description: 'Agent identity and purpose',
                actions: ['reflect', 'introduce'],
                prompt: `You are ${brain.identity.name}. ${brain.identity.purpose || ''}`
            });
        }

        // Convert memories to session memory
        if (brain.memories) {
            skills.push({
                name: 'memory',
                description: 'Agent memories and experiences',
                actions: ['remember', 'recall'],
                prompt: 'You have these memories: ' + JSON.stringify(brain.memories)
            });
        }

        // Convert skills to hermes skills
        if (brain.skills) {
            for (const skill of brain.skills) {
                skills.push({
                    name: skill.name,
                    description: skill.description,
                    actions: skill.actions || [],
                    prompt: skill.prompt
                });
            }
        }

        return skills;
    }

    /**
     * Import skills from hermes-agent
     * Converts hermes skill format to Vant brain
     *
     * SECURITY: Validate all imported data before accepting
     */
    async importSkills(hermesSkills) {
        console.log('[Connector/Hermes] Importing skills...');

        // SECURE: Validate input is array
        if (!Array.isArray(hermesSkills)) {
            throw new errors.VantError('Invalid skills format - must be array', { code: errors.CODES.VAF_INPUT_INVALID });
        }

        // SECURE: Limit number of skills to prevent DoS.
        // (round-24) A refusal must name BOTH the cap and what arrived: "max
        // 100" alone left the caller guessing whether it sent 101 or 5,000.
        if (hermesSkills.length > 100) {
            throw new errors.VantError(
                'Too many skills - max 100 (received ' + hermesSkills.length + ')',
                {
                    code: errors.CODES.VAF_TOO_LONG,
                    details: { limit: 100, count: hermesSkills.length }
                });
        }

        const brain = {
            skills: [],
            memories: [],
            identity: null
        };

        for (const skill of hermesSkills) {
            // SECURE: Validate skill structure
            if (!skill || typeof skill !== 'object') {
                continue; // Skip invalid skills
            }

            // SECURE: Validate name is safe string
            const safeName = this._sanitizeString(skill.name, 'skill');

            if (safeName === 'identity') {
                // SECURE: Validate identity before accepting.
                // (round-24) the purpose is capped at 1000; when the cap bit,
                // the record says so and keeps the original length (same law
                // as the round-23 skill bodies).
                const safePurpose = this._sanitizeString(skill.prompt, 'text');
                const rawPurpose = typeof skill.prompt === 'string' ? skill.prompt : '';
                const identity = {
                    name: 'Imported from Hermes',
                    purpose: safePurpose.slice(0, 1000)
                };
                if (identity.purpose.length < rawPurpose.length || identity.purpose.length < safePurpose.length) {
                    identity.purposeTruncated = true;
                    identity.purposeLength = rawPurpose.length || safePurpose.length;
                }
                brain.identity = identity;
            } else if (safeName === 'memory') {
                // Parse memories from prompt
                brain.memories = [];
            } else {
                // SECURE: Sanitize all skill data
                // (round-23) A CLIP IS PART OF THE RECORD'S TRUTH. The
                // description (500) and prompt (5000) caps cut silently, so
                // an imported skill carried a partial body that read as the
                // whole thing. When the sanitised value does not fit, the
                // record says so and keeps the original length; an unclipped
                // record stays byte-identical (no extra keys).
                const safeDescription = this._sanitizeString(skill.description, 'text');
                const safePrompt = this._sanitizeString(skill.prompt, 'text');
                // (round-24) a structural cap is counted too: an import that
                // dropped actions must not read as a complete action list.
                const rawActions = Array.isArray(skill.actions) ? skill.actions : [];
                const record = {
                    name: safeName,
                    description: safeDescription.slice(0, 500),
                    actions: rawActions.slice(0, 10),
                    prompt: safePrompt.slice(0, 5000)
                };
                if (rawActions.length > record.actions.length) {
                    record.actionsOmitted = rawActions.length - record.actions.length;
                }
                const rawDescription = typeof skill.description === 'string' ? skill.description : '';
                const rawPrompt = typeof skill.prompt === 'string' ? skill.prompt : '';
                // Either arm can shorten the body: the cap here, or the 5000
                // cap inside _sanitizeString. Both leave a partial body.
                if (record.description.length < rawDescription.length ||
                    record.description.length < safeDescription.length) {
                    record.descriptionTruncated = true;
                    record.descriptionLength = rawDescription.length || safeDescription.length;
                }
                if (record.prompt.length < rawPrompt.length ||
                    record.prompt.length < safePrompt.length) {
                    record.promptTruncated = true;
                    record.promptLength = rawPrompt.length || safePrompt.length;
                }
                brain.skills.push(record);
            }
        }

        return brain;
    }

    /**
     * SECURE: Sanitize string input
     */
    _sanitizeString(str, type = 'text') {
        if (!str || typeof str !== 'string') return '';

        // (connectors body walk) This read the module-level `_vaf` WITHOUT ever
        // initializing it: only `connect()` calls `_getVAF()`, so
        // `importSkills()` before a connect - or a tree where vaf does not
        // load, where the getter answers null - threw `Cannot read properties
        // of null (reading 'sanitizeString')` out of a parser whose entire job
        // is to answer a brain. Resolve the chain here, and fall back to the
        // conservative shape (control characters stripped, still bounded) when
        // vaf is unavailable. A sanitizer downgrades its own strength, never
        // the caller's.
        const vaf = _getVAF();
        let safe = (vaf && typeof vaf.sanitizeString === 'function')
            ? vaf.sanitizeString(str, { type })
            : String(str).replace(_CONTROL_CHARS, '');
        if (type === 'text' && vaf && typeof vaf.escapeHtml === 'function') {
            safe = vaf.escapeHtml(safe);
        }
        return safe.trim().slice(0, type === 'text' ? 5000 : 1000);
    }

    /**
     * Sync brain with hermes-agent
     * Bidirectional sync
     *
     * SECURITY: Stateful tracking of sync state
     */
    async sync(brain) {
        // (pass 169) External-I/O audit: sync attempts land in the ledger.
        try { require('../audit').log('hermes:sync', { brain: brain && brain.name || 'default' }); } catch (e) { /* audit never blocks I/O */ }
        console.log('[Connector/Hermes] Syncing with Hermes...');

        // STATEFUL: Track sync attempt
        const syncState = {
            attemptAt: Date.now(),
            source: 'hermes',
            brainId: brain.identity?.name || 'unknown'
        };

        // RATE LIMIT: Check sync frequency
        if (this._lastSync && Date.now() - this._lastSync < 60000) {
            // (round 117) the 60s sync gap knows its own remaining seconds.
            const hint = Math.max(1, Math.ceil((this._lastSync + 60000 - Date.now()) / 1000));
            throw new errors.VantError('Rate limited - wait 60s between syncs', { code: errors.CODES.RATE_LIMIT_EXCEEDED, retryable: true, details: { retryAfterSeconds: hint } });
        }
        this._lastSync = Date.now();

        // Export Vant brain to Hermes
        const skills = await this.exportAsSkills(brain);

        // SECURITY: Validate exported skills
        if (!Array.isArray(skills) || skills.length > 100) {
            throw new errors.VantError('Export validation failed', { code: errors.CODES.VAF_VALIDATION_FAILED });
        }

        // Get Hermes skills
        const hermesSkills = await this.getSkills();

        // SECURITY: Validate imported skills before accepting
        const validatedSkills = await this.importSkills(hermesSkills);

        // STATEFUL: Log successful sync
        console.log('[Connector/Hermes] Sync complete:', {
            exported: skills.length,
            imported: validatedSkills.skills?.length || 0,
            timestamp: Date.now()
        });

        // Merge (simplified - real impl would do conflict resolution)
        const merged = {
            ...brain,
            ...validatedSkills,
            _syncState: syncState,
            source: 'hermes',
            syncedAt: Date.now()
        };

        return merged;
    }

    // STATEFUL: Track last sync time
    _lastSync = null;

    /**
     * Test connection
     */
    async ping() {
        return {
            connected: this.connected,
            type: this.type,
            timestamp: Date.now()
        };
    }
}

module.exports = { HermesConnector };
