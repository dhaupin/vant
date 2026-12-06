/**
 * Vant Security Gates (v0.8.6)
 * STATEFUL security tracking for agent connections
 *
 * INTEGRATES WITH: lib/trust.js
 * - Uses trust.getScore() for trust assessment
 * - Uses trust.record() to track interactions
 * - Uses trust.can() for capability checks
 *
 * This module tracks:
 * - Trusted agents
 * - Security decisions
 * - Connection history
 * - Risk scores
 *
 * SECURITY:
 * - Stateful tracking
 * - Audit logging
 * - Risk assessment
 * - Decision history
 * - Trust system integration
 */

const fs = require('fs');
const _path = require('path');

// Persistence file
const GATE_DB = '.agent_tmp/security-gates.json';

// Lazy-load trust system
let _trust = null;
function _getTrust() {
    if (!_trust) {
        try { _trust = require('../trust'); } catch (e) { return null; }
    }
    return _trust;
}

/**
 * Security Gates - Stateful tracker
 */
class SecurityGates {
    constructor() {
        this.trusted = new Map();      // Trusted agent IDs
        this.blocked = new Map();     // Blocked agent IDs
        this.history = [];            // Decision history
        this.riskScores = new Map();  // Risk scores by agent

        // (round 52) The load and save verdicts are state, not log lines: a
        // caller has to be able to tell an empty DB from an unreadable one and
        // a written DB from a refused write.
        this._loadVerdict = { loaded: false, reason: 'unstarted', code: null };
        this._saveVerdict = null;

        // Load persisted state
        this._load();
    }

    /**
     * Load persisted gate state
     */
    _load() {
        // (round 52) `absent` and `unreadable` used to be the same answer here:
        // any read/parse failure logged "No persisted state" and the next save
        // overwrote whatever the file still held. A corrupt DB now keeps its
        // bytes as evidence and refuses the overwrite (see _save).
        if (!fs.existsSync(GATE_DB)) {
            this._loadVerdict = { loaded: false, reason: 'absent', code: null };
            return this._loadVerdict;
        }
        try {
            const data = JSON.parse(fs.readFileSync(GATE_DB, 'utf8'));
            this.trusted = new Map(data.trusted || []);
            this.blocked = new Map(data.blocked || []);
            this.history = data.history || [];
            this.riskScores = new Map(data.riskScores || []);
            this._loadVerdict = { loaded: true, reason: 'loaded', code: null };
            console.log('[Security/Gates] Loaded gate state');
        } catch (e) {
            const corrupt = e instanceof SyntaxError;
            const verdict = {
                loaded: false,
                reason: corrupt ? 'corrupt' : 'unreadable',
                code: corrupt ? 'E_GATE_DB_CORRUPT' : 'E_GATE_DB_UNREADABLE',
                detail: String((e && e.message) || e).slice(0, 200)
            };
            try {
                const evidence = GATE_DB + '.corrupt-' + Date.now();
                fs.copyFileSync(GATE_DB, evidence);
                verdict.evidence = evidence;
            } catch (e2) { /* the refusal stands without a copy */ }
            this._loadVerdict = verdict;
            console.log('[Security/Gates] Existing gate DB ' + verdict.reason + ' (' + verdict.code + '); refusing to overwrite it');
        }
        return this._loadVerdict;
    }

    /**
     * Persist gate state
     * (P2 #27) Atomic write — a crash mid-save must never leave a truncated
     * trust/block DB (that would silently reset every breaker on next load).
     * The write failing (e.g. capability refusal) is logged, never thrown —
     * persistence must not break trust evaluation.
     */
    _save() {
        // (round 52) A failed save used to be a log line and nothing else, so
        // the caller could not tell a written gate DB from a refused one.
        if (this._loadVerdict && (this._loadVerdict.reason === 'corrupt' || this._loadVerdict.reason === 'unreadable')) {
            // NEVER WRITE OVER A DB WE COULD NOT READ: the rows it still holds
            // (trusted/blocked) would be replaced by this half-view.
            this._saveVerdict = {
                saved: false,
                reason: 'load-refused',
                code: 'E_GATE_LOAD_UNREADABLE',
                detail: this._loadVerdict.detail || null
            };
            console.log('[Security/Gates] Save refused: the existing DB is unreadable (' + this._saveVerdict.code + ')');
            return this._saveVerdict;
        }
        try {
            require('../primitives').atomicWriteFile(GATE_DB, JSON.stringify({
                trusted: Array.from(this.trusted.entries()),
                blocked: Array.from(this.blocked.entries()),
                history: this.history.slice(-100),
                riskScores: Array.from(this.riskScores.entries())
            }, null, 2));
            this._saveVerdict = { saved: true, reason: 'saved', code: null };
            return this._saveVerdict;
        } catch (e) {
            this._saveVerdict = {
                saved: false,
                reason: 'write-failed',
                code: 'E_GATE_SAVE_FAILED',
                detail: String((e && e.message) || e).slice(0, 200)
            };
            console.log('[Security/Gates] Failed to persist:', e.message);
            return this._saveVerdict;
        }
    }

    /**
     * Assess risk of connecting to an agent
     */
    assessRisk(agentId, metadata = {}) {
        const factors = [];
        let score = 0;

        if (this.trusted.has(agentId)) {
            factors.push({ factor: 'trusted', impact: -30 });
            score -= 30;
        }

        if (this.blocked.has(agentId)) {
            factors.push({ factor: 'blocked', impact: +50 });
            score += 50;
        }

        const historyEntry = this.history.find(h => h.agentId === agentId);
        if (historyEntry) {
            if (historyEntry.decisions?.filter(d => d.allowed).length > 5) {
                factors.push({ factor: 'good_history', impact: -10 });
                score -= 10;
            }
        }

        if (!metadata.source || metadata.source === 'unknown') {
            factors.push({ factor: 'unknown_source', impact: +20 });
            score += 20;
        }

        if (metadata.hasValidData === false) {
            factors.push({ factor: 'invalid_data', impact: +15 });
            score += 15;
        }

        if (metadata.connectionType === 'remote') {
            factors.push({ factor: 'remote_connection', impact: +10 });
            score += 10;
        }

        score = Math.max(0, Math.min(100, score));
        return { score, factors };
    }

    /**
     * Make a security decision
     * INTEGRATES WITH: trust.js
     */
    decide(agentId, action, allowed, reason) {
        const decision = {
            agentId,
            action,
            allowed,
            reason,
            timestamp: Date.now(),
            riskScore: this.riskScores.get(agentId) || 0
        };

        this.history.push(decision);

        let trustVerdict = null;
        if (allowed) {
            const current = this.riskScores.get(agentId) || 50;
            this.riskScores.set(agentId, Math.max(0, current - 5));

            // INTEGRATE: Record positive interaction in trust system.
            // positive:true - trust.record() treats a record without it as
            // NEGATIVE, so every allowed decision used to cost the agent the
            // same penalty as a blocked one.
            trustVerdict = this._recordTrust(agentId, 'connection_allowed', {
                positive: true,
                action,
                riskScore: this.riskScores.get(agentId),
                reason
            });
        } else {
            const current = this.riskScores.get(agentId) || 50;
            this.riskScores.set(agentId, Math.min(100, current + 20));

            // INTEGRATE: Record blocked attempt in trust system
            trustVerdict = this._recordTrust(agentId, 'connection_blocked', {
                action,
                riskScore: this.riskScores.get(agentId),
                reason
            });
        }

        // (round 52) The reputation move rides back on the decision. It used
        // to be discarded, so a decision taken while trust could not persist
        // looked identical to one whose score landed. A persistence failure
        // does not flip the verdict (trust is evidence, not the gate), but it
        // must be visible where the decision is read.
        // Tri-state on purpose: `null` means no trust module (or no verdict
        // field) was reachable - an ABSENT answer, never a landed one.
        decision.trustPersisted = trustVerdict && typeof trustVerdict.persisted === 'boolean'
            ? trustVerdict.persisted
            : null;
        if (decision.trustPersisted === false) {
            decision.trustRecordError = trustVerdict.error || trustVerdict.reason || null;
            decision.factors = [{
                factor: 'trust_persist_failed',
                impact: 0,
                code: trustVerdict.code || 'E_TRUST_PERSIST'
            }];
        }

        const saved = this._save();
        decision.gatePersisted = saved.saved === true;
        if (!decision.gatePersisted) {
            decision.factors = (decision.factors || []).concat([{
                factor: 'gate_persist_failed',
                impact: 0,
                code: saved.code || 'E_GATE_SAVE_FAILED'
            }]);
        }
        return decision;
    }

    /**
     * Record a trust interaction and return its verdict (never throws).
     * `null` means no trust module was reachable at all - an absent verdict,
     * never a landed one.
     */
    _recordTrust(agentId, type, data) {
        const trust = _getTrust();
        if (!trust || typeof trust.record !== 'function') return null;
        let verdict;
        try {
            verdict = trust.record(agentId, type, data);
        } catch (e) {
            return { persisted: false, error: String((e && e.message) || e).slice(0, 200), code: 'E_TRUST_THROW' };
        }
        if (verdict && typeof verdict.then === 'function') {
            // A promise is not a verdict; reporting it as one would be the same
            // lie in a new place.
            return { persisted: false, error: 'trust.record answered a promise', code: 'E_TRUST_ASYNC' };
        }
        if (!verdict || typeof verdict !== 'object') {
            return { persisted: false, error: 'trust.record answered no verdict', code: 'E_TRUST_NO_VERDICT' };
        }
        return verdict;
    }

    /**
     * Trust an agent
     */
    trust(agentId, reason = '') {
        this.trusted.set(agentId, {
            trustedAt: Date.now(),
            reason,
            trustedBy: 'nova'
        });
        this._save();
    }

    /**
     * Block an agent
     */
    block(agentId, reason = '') {
        this.blocked.set(agentId, {
            blockedAt: Date.now(),
            reason,
            blockedBy: 'nova'
        });
        this._save();
    }

    /**
     * Check if agent is allowed
     * INTEGRATES WITH: trust.js for trust score
     */
    canConnect(agentId, metadata = {}) {
        // 1. Always block known bad agents
        if (this.blocked.has(agentId)) {
            return { allowed: false, reason: 'Agent is blocked' };
        }

        // 2. Check trust system for external trust score
        let trustScore = null;
        let trustDenial = null;
        const trust = _getTrust();
        if (trust && trust.getScore) {
            try {
                trustScore = trust.getScore(agentId);
            } catch (e) {
                trustDenial = (e && e.message) ? e.message : String(e);
            }
        }

        // (finding, 2026-12-04) A DENIAL IS NOT A NEUTRAL SCORE. This catch used
        // to swallow the trust ledger's refusal, leaving `trustScore` null - which
        // is indistinguishable from "this agent has no history", and null can only
        // ever make an agent look SAFER (it skips both the high-trust and the
        // low-trust adjustments). lib/trust.js now refuses every read against an
        // unreadable ledger, so the swallow would be systematic rather than a
        // one-off. A connect gate refuses instead of guessing.
        if (trustDenial !== null) {
            return {
                allowed: false,
                reason: 'Trust ledger unreadable (fail-closed)',
                score: null,
                factors: [{ factor: 'trust_unreadable', impact: 0, detail: String(trustDenial).slice(0, 160) }],
                trustScore: null
            };
        }

        // 3. Assess local risk
        const { score, factors } = this.assessRisk(agentId, metadata);

        // 4. Combine local risk with external trust
        let adjustedScore = score;

        // If external trust system says agent is trusted, reduce local risk
        if (trustScore !== null && trustScore > 0.7) {
            adjustedScore = Math.max(0, score - 20);
            factors.push({ factor: 'high_trust_score', impact: -20, trustScore });
        }

        // If external trust system says agent is untrusted, increase local risk
        if (trustScore !== null && trustScore < 0.3) {
            adjustedScore = Math.min(100, score + 30);
            factors.push({ factor: 'low_trust_score', impact: +30, trustScore });
        }

        // 5. Decision thresholds
        if (adjustedScore >= 70) {
            return { allowed: false, reason: 'High risk score', score: adjustedScore, factors, trustScore };
        }

        if (adjustedScore >= 40) {
            return { allowed: true, reason: 'Allowed with caution', score: adjustedScore, factors, trustScore };
        }

        return { allowed: true, reason: 'Low risk', score: adjustedScore, factors, trustScore };
    }

    /**
     * Get security status
     */
    status() {
        return {
            trusted: this.trusted.size,
            blocked: this.blocked.size,
            history: this.history.length,
            agentsTracked: this.riskScores.size
        };
    }
}

module.exports = { SecurityGates };
