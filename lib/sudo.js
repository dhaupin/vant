/**
 * Sudo - AI-first permission system (v0.8.6)
 * WITH EVENT EMISSIONS - escalation emits globally
 *
 * NOT user-based. Task-based, context-aware, auto-scaling.
 *
 * SCOPES (like OAuth):
 * - read: brain/file read
 * - write: brain/file write
 * - exec: shell commands
 * - network: HTTP requests
 * - spawn: create agents
 *
 * CONCEPTS:
 * - Tasks: What agent is working on
 * - Auto-scale: Permissions grow with task
 * - Least-ask: Prompt for new permissions
 * - Context-aware: Track usage, suggest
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

const path = require('path');
const errors = require('./error');
const clock = require('./clock');

// Task state
let _tasks = new Map();        // taskId -> { scopes, history, escalated }
let _callbacks = new Map();     // pending escalations
let _locked = false;

// ==================== THE GRANT TTL ASKS THE CLOCK GUARD (vant#637) ========
// A TTL grant is a freshness decision: `expiresAt > Date.now()` answers "is
// this escalation still live?". A backward step EXTENDS the grant (a revoked
// window comes back), and a forward step ends it early inside a task that is
// still running. Neither is a clock reading the caller may have; the guard
// samples wall against monotonic time and refuses while they disagree.
//
// The guard is created lazily and re-created when the clock SOURCE changes, so
// a test that installs `clock.fake()` gets a fresh baseline instead of a
// one-hour apparent jump on its first decision.
let _clockGuard = null;
let _clockGuardSource = null;
let _clockRefusals = 0;

function _clockTrust(decision) {
    const clockGuard = require('./clock-guard');
    const src = clock.source();
    if (!_clockGuard || src !== _clockGuardSource) {
        _clockGuard = clockGuard.createGuard();
        _clockGuardSource = src;
    }
    try {
        _clockGuard.assertTrusted(decision);
        return { trusted: true };
    } catch (e) {
        return { trusted: false, code: e.code, details: e.details || {} };
    }
}

/** Test seam: drop the guard so the next decision takes a fresh baseline. */
function _resetClockGuard() {
    _clockGuard = null;
    _clockGuardSource = null;
}

/** How many grant decisions were refused because the clock was untrusted. */
function clockRefusals() {
    return _clockRefusals;
}

// ==================== DURATIONS RIDE THE MONOTONIC CLOCK =====================
// A TTL grant, a revalidation window and an escalation rate window are all
// ELAPSED-TIME questions. Every live deadline is compared with `_now()`
// (`clock.nowMono()`), while the `expiresAt` field and every audit row stay
// WALL stamps because callers read them as instants after the call.
function _now() {
    return clock.nowMono();
}

/** Is this grant live right now? The wall stamp is only a fallback for a row
 * created under another clock source (test clock swaps). */
function _grantIsLive(g, monoNow, wallNow) {
    if (typeof g.expiresAtMono === 'number' && Number.isFinite(g.expiresAtMono)
        && g._clockSource === clock.source()) {
        return monoNow < g.expiresAtMono;
    }
    return g.expiresAt > wallNow;
}

/** A forward wall step must not void a live grant while the guard settles:
 * remember the untrusted interval so its monotonic deadline is paused for
 * that interval on the next trusted check. */
function _suspendGrantForForwardJump(g) {
    if (g._clockSource === clock.source() && typeof g.expiresAtMono === 'number'
        && typeof g._suspendAtMono !== 'number') {
        g._suspendAtMono = _now();
    }
}

function _rebaseSuspendedGrant(g, monoNow) {
    if (typeof g._suspendAtMono === 'number') {
        if (typeof g.expiresAtMono === 'number' && Number.isFinite(g.expiresAtMono)) {
            g.expiresAtMono += Math.max(0, monoNow - g._suspendAtMono);
        }
        delete g._suspendAtMono;
    }
}

// ==================== ESCALATION WHITELIST (prd-sudo.md §3) ====================
// Per-service policies define what scopes a service may request, how long an
// escalation may live (maxTTL), whether it is auto-approved or needs a user
// callback, and whether expiring grants are revalidated or revoked.
const ESCALATION_WHITELIST = {
    boot: {
        allowedScopes: ['write', 'network', 'spawn', 'exec'],
        maxTTL: 300000,           // 5 minutes
        autoApprove: ['write', 'network'],
        requiresCallback: ['exec', 'spawn'],
        revalidate: true
    },
    network: {
        allowedScopes: ['network'],
        maxTTL: 600000,           // 10 minutes
        autoApprove: ['network'],
        requiresCallback: [],
        revalidate: true
    },
    storage: {
        allowedScopes: ['write'],
        maxTTL: 300000,           // 5 minutes
        autoApprove: ['write'],
        requiresCallback: [],
        revalidate: true
    },
    mcp: {
        allowedScopes: ['read', 'write', 'network', 'exec'],
        maxTTL: 180000,           // 3 minutes
        autoApprove: ['read'],
        requiresCallback: ['write', 'network', 'exec'],
        revalidate: false
    },
    agents: {
        allowedScopes: ['spawn', 'write'],
        maxTTL: 300000,           // 5 minutes
        autoApprove: [],
        requiresCallback: ['spawn', 'write'],
        revalidate: false
    },
    trust: {
        allowedScopes: ['write'],
        maxTTL: 300000,           // 5 minutes
        autoApprove: ['write'],
        requiresCallback: [],
        revalidate: false
    },
    default: {
        allowedScopes: [],
        maxTTL: 60000,            // 1 minute
        autoApprove: [],
        requiresCallback: [],
        revalidate: false
    }
};

// TTL-granted scopes: taskId -> Map(scope -> { service, expiresAt, auto, revalidations })
let _grants = new Map();

/**
 * (T1023) Drop a task's grant row once it holds no scopes.
 *
 * `_grants` is keyed by task, and every path that removed a scope - the lazy
 * expiry in can(), revoke(), a failed revalidation - left the empty Map behind.
 * A long-lived process therefore accumulated one empty row per task that ever
 * escalated, and a grant for a task that no longer exists was never collected.
 * A grant that cannot be honoured is not a grant: the row goes.
 */
function _dropEmptyGrantRow(taskId) {
    const grants = _grants.get(taskId);
    if (grants && grants.size === 0) _grants.delete(taskId);
}

/**
 * Inspection: how many task rows and scopes the grant table holds.
 * `tasks` counts ROWS (including a row that holds no scope - the leak this
 * function exists to make visible), `scopes` counts live grants.
 */
function grantStats() {
    let scopes = 0;
    for (const grants of _grants.values()) scopes += grants.size;
    return { tasks: _grants.size, scopes };
}

// (prd-sudo: metrics) shared registry instrumentation — lazy accessor so
// module load order is untouched. Never throws into sudo paths.
let _metrics = null;
function _m() {
    try { if (!_metrics) _metrics = require('./metrics'); return _metrics; }
    catch (e) { return null; }
}
function _gaugeActive() {
    const m = _m(); if (!m) return;
    let n = 0;
    for (const grants of _grants.values()) n += grants.size;
    m.setGauge('vant_sudo_grants_active', n, { layer: 'sudo' });
}

// ==================== SERVICE HEALTH-CHECK REGISTRY (prd-sudo.md §12) ====================
// "Automated revalidation with service health checks": services may register
// an async health probe. The revalidation loop consults it when a
// revalidate:true grant expires — healthy extends, unhealthy revokes.
// No check registered for a service ⇒ treated as healthy (backward
// compatible with the plain-TTL revalidation behavior).
const HEALTH_CHECK_TIMEOUT_MS = _envInt(process.env.VANT_SUDO_HEALTH_TIMEOUT, 1000);

// service name -> { check, description }
let _healthChecks = new Map();

/**
 * Register a health check for a service (prd-sudo.md §12).
 * @param {string} service - Service name (e.g. 'network', 'storage')
 * @param {Function} check - Async () => boolean (or { ok }) — truthy means healthy
 * @param {Object} [options] - { description }
 */
function registerHealthCheck(service, check, options = {}) {
    try {
        if (typeof service !== 'string' || !service.trim()) return { registered: false, reason: 'invalid_service' };
        if (typeof check !== 'function') return { registered: false, reason: 'invalid_check' };
        _healthChecks.set(service, { check, description: String(options.description || '') });
        return { registered: true, service };
    } catch (e) {
        return { registered: false, reason: e.message };
    }
}

/** Remove a registered health check. */
function unregisterHealthCheck(service) {
    return { removed: _healthChecks.delete(service) };
}

/** List registered checks (inspection/testing). */
function getHealthChecks() {
    const out = {};
    for (const [service, hc] of _healthChecks) {
        out[service] = { description: hc.description, hasCheck: typeof hc.check === 'function' };
    }
    return out;
}

/**
 * Run one registered check with a hard timeout. Never throws.
 * @returns {Promise<{healthy: boolean, detail: string}>}
 */
async function _runCheck(hc) {
    let timer = null;
    try {
        const r = await Promise.race([
            Promise.resolve().then(hc.check).then(
                (v) => ({ healthy: !!v && !(typeof v === 'object' && v.ok === false), detail: '' }),
                (e) => ({ healthy: false, detail: e.message || 'check threw' })
            ),
            new Promise((resolve) => {
                timer = setTimeout(() => resolve({ healthy: false, detail: 'timeout' }), HEALTH_CHECK_TIMEOUT_MS);
            })
        ]);
        return r;
    } catch (e) {
        return { healthy: false, detail: e.message || 'check failed' };
    } finally {
        if (timer) clearTimeout(timer);
    }
}

/**
 * Run all registered health checks (CLI/inspection helper).
 * @returns {Promise<{service: string, healthy: boolean, detail: string}[]>}
 */
async function runHealthChecks() {
    const results = [];
    for (const [service, hc] of _healthChecks) {
        const r = await _runCheck(hc);
        results.push({ service, healthy: r.healthy, detail: r.detail });
    }
    return results;
}

// ==================== PERSISTENT ESCALATION AUDIT LOG (prd-sudo.md) ====================
// Every escalation decision (requested/granted/denied/revalidated) is appended
// to a JSONL file so the trail survives process exit.
// (pass 75, issue #98 — owner ruling) The trail is the AGENT'S MEMORY, so it
// lives in the ACTIVE brain's tree (state-store resolver: VANT_BRAIN env >
// currentBrain). Policies and templates below stay platform-global — they
// constrain WHAT escalation is allowed, an OS-level concern. Legacy flat
// models/private/sudo/escalations.jsonl files migrate into the active brain
// on first audit access, then are removed.
// Routed through FileStorage for vaf containment; append semantics =
// read-modify-write to keep the atomic-write contract.
// Env-tunable ints: garbage values fall back to the default instead of NaN
// (NaN would disable the audit cap, break rate math, and make timers fire
// immediately).
function _envInt(raw, dflt) {
    const n = parseInt(raw, 10);
    return Number.isFinite(n) && n > 0 ? n : dflt;
}
const _AUDIT_LEGACY_REL = 'models/private/sudo/escalations.jsonl';
const AUDIT_MAX_ENTRIES = _envInt(process.env.VANT_SUDO_AUDIT_MAX, 2000);

// (pass 75, #98) One-time carry: legacy flat trail -> active brain's tree.
// Handles BOTH upgrade orderings: legacy-only (carry + remove) and the
// both-exist case (e.g. an old backup restored after post-#98 use — legacy
// entries append into the live trail, then the legacy file is removed).
// Best-effort by the same contract as the audit itself: any failure leaves
// the legacy file in place for the next attempt and never breaks escalation.
function _migrateLegacyAudit(rel) {
    try {
        const store = _sudoStore();
        if (!store.has(_AUDIT_LEGACY_REL)) return;   // nothing legacy to carry
        const legacy = store.read(_AUDIT_LEGACY_REL);
        if (!legacy || !String(legacy).trim()) {
            store.delete(_AUDIT_LEGACY_REL);         // empty husk: just remove
            return;
        }
        if (store.has(rel)) {
            // Both exist: append legacy entries into the live trail.
            const existing = store.read(rel);
            store.write(rel, String(existing || '').replace(/\n?$/, '\n') + legacy.replace(/\n?$/, '\n') + '\n');
        } else {
            store.write(rel, legacy);
        }
        // (round 16) Empty the husk BEFORE the delete attempt. When that
        // delete is refused (read-only tree, vaf block, a peer holding the
        // file), the legacy bytes stayed put and the NEXT audit op carried
        // them in again — the trail grew one duplicate row per escalation,
        // forever. An empty husk only retries the delete.
        try { store.write(_AUDIT_LEGACY_REL, ''); } catch (e) { /* delete still tried below */ }
        store.delete(_AUDIT_LEGACY_REL);
    } catch (e) { /* legacy file stays; retry on next audit op */ }
}

// (pass 75, #98) Resolve the audit trail path PER CALL so pushBrain and
// VANT_BRAIN moves take effect immediately (long-lived node processes).
// No active brain resolvable -> legacy global path (safe degradation;
// the audit must never break the escalation path itself).
function _auditRel() {
    let name = null;
    try {
        name = require('./state-store').currentBrain();
    } catch (e) { name = null; }
    if (!name) return _AUDIT_LEGACY_REL;
    const rel = 'models/private/' + name + '/sudo/escalations.jsonl';
    _migrateLegacyAudit(rel);
    return rel;
}

function _appendAuditLog(entry) {
    try {
        const Storage = require('./storage');
        if (typeof Storage.FileStorage !== 'function') return;
        // (pass 24) anchor: install root via VANT_REPO_ROOT (falls back to
        // this install tree) instead of __dirname guessing. _sudoStore is
        // hoisted, so calling it here is safe.
        const store = _sudoStore();
        const existing = store.read(_auditRel());
        let lines = existing ? existing.split('\n').filter(l => l.trim()) : [];
        lines.push(JSON.stringify(entry));
        if (lines.length > AUDIT_MAX_ENTRIES) {
            lines = lines.slice(lines.length - AUDIT_MAX_ENTRIES); // keep newest
        }
        store.write(_auditRel(), lines.join('\n') + '\n');
        // (K8-row kernel witness) succeed of elevation across ops: the
        // escalation record just landed — journal the cross-op success
        // through the kernel gate, best-effort (clerk-not-judge: a witness
        // fault never breaks the audit path; the kernel carries the typed
        // refusal on its own ledger). Kernel time only.
        try {
            const { sudoWitnessSucceed } = require('./sudo-kernel-witness');
            sudoWitnessSucceed(entry);
        } catch (_e) { /* best effort */ }
    } catch (e) {
        // Audit persistence must never break the escalation path itself.
        // The event-bus emit above still fires; this is best-effort disk.
    }
}

function getEscalationAuditLog(limit = 100) {
    try {
        // (pass 24) shared store helper — was a duplicate store construction.
        const store = _sudoStore();
        const raw = store.read(_auditRel());
        if (!raw) return [];
        const lines = raw.split('\n').filter(l => l.trim());
        return lines.slice(Math.max(0, lines.length - limit)).map(l => {
            try { return JSON.parse(l); } catch (e) { return { raw: l, parseError: true }; }
        });
    } catch (e) {
        return [];
    }
}

// ==================== PER-ESCALATION RATE LIMITING (prd-sudo.md) ====================
// Cap how often the same task+scope+service may escalate within a window.
// Prevents brute-forcing the auto-approve paths. Env-tunable, off beyond
// default caps.
const RATE_WINDOW_MS = _envInt(process.env.VANT_SUDO_RATE_WINDOW_MS, 60000);
const RATE_MAX_PER_WINDOW = _envInt(process.env.VANT_SUDO_RATE_MAX, 20);
const _rateCounts = new Map(); // key -> [timestamps]

function _rateLimitKey(taskId, scope, service) {
    return `${taskId}|${scope}|${service}`;
}

let _rateClockSource = null;
function _checkEscalationRate(taskId, scope, service) {
    const key = _rateLimitKey(taskId, scope, service);
    const src = clock.source();
    if (src !== _rateClockSource) {
        _rateCounts.clear();
        _rateClockSource = src;
    }
    const now = _now();
    const hits = (_rateCounts.get(key) || []).filter(t => now - t < RATE_WINDOW_MS);
    if (hits.length >= RATE_MAX_PER_WINDOW) {
        _rateCounts.set(key, hits);
        return { allowed: false, reason: `rate_limited: ${hits.length} escalations in ${RATE_WINDOW_MS}ms` };
    }
    hits.push(now);
    _rateCounts.set(key, hits);
    return { allowed: true };
}

// ==================== ESCALATION TEMPLATES (prd-sudo.md) ====================
// Named, reusable escalation bundles for common workflows. A template pins
// service+scope+ttl(+reason) and is applied via escalate() so the whitelist,
// rate limiter, and audit log still govern every grant — templates are sugar,
// never a bypass. Persistence routes through FileStorage (vaf-contained).
// (pass 75, #98) GLOBAL BY DESIGN (owner ruling): grant templates and
// policies constrain WHAT escalation is allowed — an OS-level concern, not
// per-agent memory. Deliberately NOT brain-scoped; see the census Tier C.
const TEMPLATES_REL = process.env.VANT_SUDO_TEMPLATES_PATH || 'models/private/sudo/templates.json';
const TEMPLATE_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

function _sudoStore() {
    const Storage = require('./storage');
    // (pass 24) anchor: the sudo store lives in the INSTALL tree's models/,
    // not the caller's cwd — resolve through lib/anchor so a host embedding
    // vant elsewhere (VANT_REPO_ROOT) still finds its own store.
    return new Storage.FileStorage({ basePath: require('./anchor').getRepoRoot() });
}

function _loadTemplates() {
    try {
        const store = _sudoStore();
        if (!store.has(TEMPLATES_REL)) return {};
        const data = store.readJson(TEMPLATES_REL);
        return (data && typeof data === 'object' && !Array.isArray(data)) ? data : {};
    } catch (e) {
        return {}; // unreadable store must never break escalation paths
    }
}

function _saveTemplates(templates) {
    _sudoStore().writeJson(TEMPLATES_REL, templates);
}

/**
 * Define (or redefine) an escalation template.
 * spec: { service, scope, ttl?, reason?, description? }
 */
function defineTemplate(name, spec) {
    if (typeof name !== 'string' || !TEMPLATE_NAME_RE.test(name)) {
        throw new errors.VantError('Invalid template name', {
            code: errors.CODES.INPUT_VALIDATION_FAILED,
            statusCode: 400,
            details: { name, pattern: TEMPLATE_NAME_RE.source }
        });
    }
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
        throw new errors.VantError('Template spec must be an object', {
            code: errors.CODES.INPUT_VALIDATION_FAILED, statusCode: 400
        });
    }
    const { service, scope, ttl, reason, description } = spec;
    if (typeof service !== 'string' || !service.trim()) {
        throw new errors.VantError('Template requires a service', {
            code: errors.CODES.INPUT_VALIDATION_FAILED, statusCode: 400
        });
    }
    if (typeof scope !== 'string' || !ALL_SCOPES.has(scope)) {
        throw new errors.VantError(`Template scope must be one of: ${[...ALL_SCOPES].join(', ')}`, {
            code: errors.CODES.INPUT_VALIDATION_FAILED, statusCode: 400
        });
    }
    if (ttl !== undefined && (typeof ttl !== 'number' || !Number.isFinite(ttl) || ttl <= 0)) {
        throw new errors.VantError('Template ttl must be a positive number (ms)', {
            code: errors.CODES.INPUT_VALIDATION_FAILED, statusCode: 400
        });
    }
    // Normalize ttl against the CURRENT effective policy so the stored value
    // is what will actually be granted; escalate() still clamps at apply time.
    const policy = ESCALATION_WHITELIST[service] || ESCALATION_WHITELIST.default;
    const effectiveTtl = Math.min(ttl ?? policy.maxTTL, policy.maxTTL);

    const template = {
        name,
        service: service.trim(),
        scope,
        ttl: effectiveTtl,
        reason: typeof reason === 'string' ? reason : '',
        description: typeof description === 'string' ? description : '',
        created: Date.now()
    };
    const templates = _loadTemplates();
    templates[name] = template;
    _saveTemplates(templates);
    _appendAuditLog({ time: Date.now(), kind: 'template_define', name, service: template.service, scope, ttl: effectiveTtl });
    _emit('sudo:template_defined', { name, service: template.service, scope });
    return template;
}

function getTemplate(name) {
    return _loadTemplates()[name] || null;
}

function listTemplates() {
    return Object.values(_loadTemplates()).sort((a, b) => a.name.localeCompare(b.name));
}

function deleteTemplate(name) {
    const templates = _loadTemplates();
    if (!templates[name]) return { deleted: false, error: 'not found', code: 'NOT_FOUND' };
    delete templates[name];
    _saveTemplates(templates);
    _appendAuditLog({ time: Date.now(), kind: 'template_delete', name });
    _emit('sudo:template_deleted', { name });
    return { deleted: true };
}

/**
 * Apply a template: routes through escalate() with the template's pinned
 * service/scope/ttl — whitelist, rate limits, and audit apply as normal.
 */
async function applyTemplate(name, taskId, options = {}) {
    const template = _loadTemplates()[name];
    if (!template) {
        throw new errors.VantError(`Template not found: ${name}`, {
            code: errors.CODES.NOT_FOUND, statusCode: 404
        });
    }
    return escalate(taskId, template.scope, {
        ...options,
        service: template.service,
        ttl: template.ttl,
        reason: options.reason || template.reason || `template:${name}`
    });
}

// ==================== POLICIES AS CODE (prd-sudo.md) ====================
// Optional, version-controlled policy overrides loaded from a JSON file
// (default models/private/sudo/policies.json, VANT_SUDO_POLICIES_PATH to
// override). Security invariant: overrides may only TIGHTEN the effective
// whitelist — scopes / auto-approve entries / callback requirements may be
// removed or added-as-stricter, TTLs lowered, revalidation forced on — never
// the reverse. An invalid or widening file is refused WHOLE (no partial
// application, no silent fallback).
const POLICIES_REL = process.env.VANT_SUDO_POLICIES_PATH || 'models/private/sudo/policies.json';
const POLICY_FIELDS = new Set(['allowedScopes', 'autoApprove', 'requiresCallback', 'maxTTL', 'revalidate']);

// Snapshot of the built-in whitelist so resetPolicies() can restore exactly
// what shipped (deep-copied at module load, before any file could override).
const _BUILTIN_WHITELIST = JSON.parse(JSON.stringify(ESCALATION_WHITELIST));

let _policiesApplied = false;
let _policiesSource = null;

function _resolvePoliciesPath() {
    // Keep the file inside the repo root (containment; same spirit as vaf).
    const root = require('./anchor').getRepoRoot();
    const resolved = path.resolve(root, POLICIES_REL);
    const rel = path.relative(root, resolved);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
        throw new errors.VantError('Policies path escapes repo root', {
            code: errors.CODES.PERMISSION_DENIED, statusCode: 403,
            details: { path: POLICIES_REL }
        });
    }
    return resolved;
}

function _readPoliciesFile() {
    const root = require('./anchor').getRepoRoot();
    const store = _sudoStore();
    const rel = path.relative(root, _resolvePoliciesPath());
    if (!store.has(rel)) return null;
    const data = store.readJson(rel);
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
        throw new errors.VantError('Policies file must be a JSON object of service entries', {
            code: errors.CODES.INPUT_VALIDATION_FAILED, statusCode: 400
        });
    }
    return data;
}

/**
 * Validate a policies file against the CURRENT effective whitelist and return
 * the planned changes. Throws on ANY violation (whole-file refusal).
 * Layered tightening: each load validates against the current effective
 * policy, so a later file can never undo an earlier tightening.
 */
function _planPolicies(file) {
    const changes = [];
    for (const [service, patch] of Object.entries(file)) {
        const current = ESCALATION_WHITELIST[service];
        if (!current) {
            throw new errors.VantError(`Policies: unknown service '${service}' (adding services is not allowed)`, {
                code: errors.CODES.PERMISSION_DENIED, statusCode: 403
            });
        }
        if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
            throw new errors.VantError(`Policies: '${service}' entry must be an object`, {
                code: errors.CODES.INPUT_VALIDATION_FAILED, statusCode: 400
            });
        }
        for (const key of Object.keys(patch)) {
            if (!POLICY_FIELDS.has(key)) {
                throw new errors.VantError(`Policies: unknown field '${key}' on '${service}' (typo?)`, {
                    code: errors.CODES.INPUT_VALIDATION_FAILED, statusCode: 400
                });
            }
        }
        const plan = { service, from: { ...current, allowedScopes: [...current.allowedScopes], autoApprove: [...current.autoApprove], requiresCallback: [...current.requiresCallback] } };

        // allowedScopes: may only narrow the current set
        if (patch.allowedScopes !== undefined) {
            if (!Array.isArray(patch.allowedScopes)) {
                throw new errors.VantError(`Policies: allowedScopes on '${service}' must be an array`, {
                    code: errors.CODES.INPUT_VALIDATION_FAILED, statusCode: 400
                });
            }
            for (const s of patch.allowedScopes) {
                if (!current.allowedScopes.includes(s)) {
                    throw new errors.VantError(`Policies: cannot add scope '${s}' to '${service}' (not currently allowed)`, {
                        code: errors.CODES.PERMISSION_DENIED, statusCode: 403
                    });
                }
            }
            plan.allowedScopes = [...new Set(patch.allowedScopes)];
        }
        const effAllowed = plan.allowedScopes || current.allowedScopes;

        // autoApprove: may only remove; entries must stay within effective scopes
        if (patch.autoApprove !== undefined) {
            if (!Array.isArray(patch.autoApprove)) {
                throw new errors.VantError(`Policies: autoApprove on '${service}' must be an array`, {
                    code: errors.CODES.INPUT_VALIDATION_FAILED, statusCode: 400
                });
            }
            for (const s of patch.autoApprove) {
                if (!current.autoApprove.includes(s)) {
                    throw new errors.VantError(`Policies: cannot auto-approve '${s}' on '${service}' (not currently auto-approved)`, {
                        code: errors.CODES.PERMISSION_DENIED, statusCode: 403
                    });
                }
                if (!effAllowed.includes(s)) {
                    throw new errors.VantError(`Policies: autoApprove '${s}' on '${service}' is outside effective allowedScopes`, {
                        code: errors.CODES.INPUT_VALIDATION_FAILED, statusCode: 400
                    });
                }
            }
            plan.autoApprove = [...new Set(patch.autoApprove)];
        }

        // requiresCallback: may only add (stricter); must keep every current
        // callback requirement that survives in the effective scope set.
        if (patch.requiresCallback !== undefined) {
            if (!Array.isArray(patch.requiresCallback)) {
                throw new errors.VantError(`Policies: requiresCallback on '${service}' must be an array`, {
                    code: errors.CODES.INPUT_VALIDATION_FAILED, statusCode: 400
                });
            }
            for (const s of patch.requiresCallback) {
                if (!effAllowed.includes(s)) {
                    throw new errors.VantError(`Policies: requiresCallback '${s}' on '${service}' is outside effective allowedScopes`, {
                        code: errors.CODES.INPUT_VALIDATION_FAILED, statusCode: 400
                    });
                }
            }
            const mustKeep = current.requiresCallback.filter(s => effAllowed.includes(s));
            for (const s of mustKeep) {
                if (!patch.requiresCallback.includes(s)) {
                    throw new errors.VantError(`Policies: cannot remove callback requirement for '${s}' on '${service}'`, {
                        code: errors.CODES.PERMISSION_DENIED, statusCode: 403
                    });
                }
            }
            plan.requiresCallback = [...new Set(patch.requiresCallback)];
        }

        // maxTTL: may only lower
        if (patch.maxTTL !== undefined) {
            if (typeof patch.maxTTL !== 'number' || !Number.isFinite(patch.maxTTL) || patch.maxTTL <= 0) {
                throw new errors.VantError(`Policies: maxTTL on '${service}' must be a positive number`, {
                    code: errors.CODES.INPUT_VALIDATION_FAILED, statusCode: 400
                });
            }
            if (patch.maxTTL > current.maxTTL) {
                throw new errors.VantError(`Policies: cannot raise maxTTL on '${service}' (${patch.maxTTL} > ${current.maxTTL})`, {
                    code: errors.CODES.PERMISSION_DENIED, statusCode: 403
                });
            }
            plan.maxTTL = patch.maxTTL;
        }

        // revalidate: forcing ON is stricter (allowed); turning OFF is not
        if (patch.revalidate !== undefined) {
            if (typeof patch.revalidate !== 'boolean') {
                throw new errors.VantError(`Policies: revalidate on '${service}' must be a boolean`, {
                    code: errors.CODES.INPUT_VALIDATION_FAILED, statusCode: 400
                });
            }
            if (current.revalidate === true && patch.revalidate === false) {
                throw new errors.VantError(`Policies: cannot disable revalidation on '${service}'`, {
                    code: errors.CODES.PERMISSION_DENIED, statusCode: 403
                });
            }
            plan.revalidate = patch.revalidate;
        }

        changes.push(plan);
    }
    return changes;
}

/**
 * Load policies-as-code from disk. Missing file = no-op (policies-as-code is
 * optional). Invalid/widening file throws WITHOUT mutating anything.
 */
function loadPolicies(options = {}) {
    const file = _readPoliciesFile();
    if (!file) return { applied: false, source: null, reason: 'no policies file' };
    const source = options.source || POLICIES_REL;
    const changes = _planPolicies(file); // validates whole file first

    for (const plan of changes) {
        const policy = ESCALATION_WHITELIST[plan.service];
        if (plan.allowedScopes) policy.allowedScopes = plan.allowedScopes;
        if (plan.autoApprove) policy.autoApprove = plan.autoApprove;
        if (plan.requiresCallback) policy.requiresCallback = plan.requiresCallback;
        if (plan.maxTTL !== undefined) policy.maxTTL = plan.maxTTL;
        if (plan.revalidate !== undefined) policy.revalidate = plan.revalidate;
    }
    _policiesApplied = true;
    _policiesSource = source;
    const record = { time: Date.now(), kind: 'policies_load', source, services: changes.map(c => c.service) };
    _appendAuditLog(record);
    _emit('sudo:policies_loaded', { source, services: record.services });
    return { applied: true, source, changes: changes.length, services: record.services };
}

/** Restore the shipped whitelist (undoes every override). */
function resetPolicies() {
    for (const [service, policy] of Object.entries(_BUILTIN_WHITELIST)) {
        ESCALATION_WHITELIST[service] = JSON.parse(JSON.stringify(policy));
    }
    _policiesApplied = false;
    _policiesSource = null;
    _appendAuditLog({ time: Date.now(), kind: 'policies_reset' });
    return { reset: true };
}

function getPoliciesStatus() {
    return {
        applied: _policiesApplied,
        source: _policiesSource,
        file: POLICIES_REL,
        services: JSON.parse(JSON.stringify(ESCALATION_WHITELIST))
    };
}

// Resolve the task context escalations should attach to: an explicit taskId
// wins; otherwise the boot task (sandbox.can checks that same task); otherwise
// 'default'.
function _resolveBootTaskId(explicit) {
    if (explicit) return explicit;
    try {
        const boot = require('./boot');
        const st = boot.getBootState && boot.getBootState();
        if (st && st.taskId) return st.taskId;
    } catch (e) { /* boot unavailable */ }
    return 'default';
}

// Revalidation loop handle
let _revalidateTimer = null;
// Revalidation cadence (P3: tunable via env, follows the VANT_* convention)
const REVALIDATE_INTERVAL_MS = _envInt(process.env.VANT_SUDO_REVALIDATE_INTERVAL_MS, 30000);

// DEFAULT SCOPES (minimal)
const DEFAULT_SCOPES = new Set(['read']);

// ALL AVAILABLE SCOPES
const ALL_SCOPES = new Set([
    'read',      // brain/file read
    'write',     // brain/file write
    'exec',     // shell exec
    'network',  // HTTP requests
    'spawn',    // create agents
    'sudo',     // grant permissions
    'admin'     // full access
]);

/**
 * Create new task context
 */
function createTask(taskId, scopes = DEFAULT_SCOPES) {
    if (_locked) throw new errors.VantError('ELOCKED', { code: errors.CODES.ELOCKED, retryable: true });

    const task = {
        id: taskId,
        scopes: new Set(typeof scopes === 'string' ? [scopes] : scopes),
        level: calculateLevel(scopes),
        history: [],       // what was used
        escalated: [],    // escalations made
        created: Date.now()
    };

    _tasks.set(taskId, task);
    _log(taskId, 'create', { scopes: Array.from(task.scopes) });

    return { task: taskId, scopes: Array.from(task.scopes) };
}

/**
 * Get task state
 */
function getTask(taskId) {
    return _tasks.get(taskId) || null;
}

/**
 * Check if task can do action
 * Honors static scopes, admin, and unexpired TTL escalation grants.
 */
function can(taskId, scope) {
    const task = _tasks.get(taskId);
    if (!task) return false;

    // Check scope
    if (task.scopes.has(scope)) return true;
    if (task.scopes.has('admin')) return true;

    // Check unexpired TTL escalation grants (prd-sudo.md §5)
    const grants = _grants.get(taskId);
    if (grants && grants.has(scope)) {
        const g = grants.get(scope);
        // (vant#637) An untrusted clock REFUSES. It does not honour the grant
        // (a backward step would extend it) and it does not revoke it (a
        // forward step would end a live task's escalation): the answer is
        // withheld for this call, and the reason is recorded.
        const trust = _clockTrust('a sudo grant TTL check');
        if (!trust.trusted) {
            _clockRefusals++;
            if (trust.details && trust.details.direction === 'forward') {
                _suspendGrantForForwardJump(g);
            }
            try {
                _appendAuditLog({
                    time: Date.now(),
                    kind: 'grant_clock_untrusted',
                    task: taskId,
                    scope,
                    code: trust.code,
                    jumpMs: trust.details.jumpMs,
                    direction: trust.details.direction
                });
            } catch (e) { /* the audit trail is best effort; the refusal is not */ }
            _emit('sudo:clock_untrusted', {
                taskId, scope, code: trust.code, jumpMs: trust.details.jumpMs
            });
            return false;
        }
        const monoNow = _now();
        _rebaseSuspendedGrant(g, monoNow);
        if (_grantIsLive(g, monoNow, clock.nowWall())) return true;
        // Expired - lazy revoke; the revalidation loop handles the rest
        grants.delete(scope);
        _dropEmptyGrantRow(taskId);
    }

    return false;
}

/**
 * Grant scope to task (auto-scale)
 */
function grant(taskId, scope) {
    if (_locked) throw new errors.VantError('ELOCKED', { code: errors.CODES.ELOCKED, retryable: true });

    let task = _tasks.get(taskId);
    if (!task) {
        task = { id: taskId, scopes: new Set(), history: [], escalated: [], created: Date.now() };
        _tasks.set(taskId, task);
    }

    task.scopes.add(scope);
    task.level = calculateLevel(task.scopes);
    _log(taskId, 'grant', { scope });

    // Process pending escalations
    if (_callbacks.has(taskId)) {
        const cb = _callbacks.get(taskId);
        cb(null, { granted: scope });
        _callbacks.delete(taskId);
    }

    return { task: taskId, granted: scope };
}

/**
 * Revoke scope from task
 */
function revoke(taskId, scope) {
    if (_locked) throw new errors.VantError('ELOCKED', { code: errors.CODES.ELOCKED, retryable: true });

    const task = _tasks.get(taskId);
    if (!task) return { error: 'not found', code: 'NOT_FOUND' };

    task.scopes.delete(scope);
    // (3b companion) revoke also clears TTL grants for the scope — otherwise
    // an auto-approved escalation stays valid until expiry regardless of
    // revoke, and escalate() short-circuits on can() forever.
    const grants = _grants.get(taskId);
    if (grants) {
        grants.delete(scope);
        _dropEmptyGrantRow(taskId);
    }
    task.level = calculateLevel(task.scopes);
    _log(taskId, 'revoke', { scope });
    const _mr = _m(); if (_mr) _gaugeActive();

    return { task: taskId, revoked: scope };
}

/**
 * Request escalation (prd-sudo.md §4/§5)
 *
 * Flow: whitelist check → auto-approve | callback | pending
 * All grants are time-bounded (TTL capped by policy maxTTL).
 *
 * @param {string} taskId - Task requesting escalation
 * @param {string} scope - Scope requested
 * @param {Object} options - { service, reason, ttl, autoGrant, callback }
 * @returns {Object} { granted, expiresAt, auto? } | { pending } | { denied, reason }
 */
async function escalate(taskId, scope, options = {}) {
    const service = options.service || 'default';
    const policy = ESCALATION_WHITELIST[service] || ESCALATION_WHITELIST.default;
    // Resolve to the process-wide boot task unless explicitly named, so grants
    // line up with what sandbox.can(agentId) checks (prd-sudo.md: can(cap) →
    // sudo.can()). Falls back to 'default' when boot hasn't run.
    taskId = options.taskId || _resolveBootTaskId(taskId);
    const task = _tasks.get(taskId);

    // Already have permission (static scope or unexpired grant)
    if (can(taskId, scope)) {
        return { granted: scope };
    }

    // (round-13) `lock()` is documented as "no grants" — grant() throws
    // ELOCKED — but the AUTO-APPROVE path below never called grant():
    // finishGrant() wrote the TTL grant straight into _grants. A locked sudo
    // therefore still handed out storage:write (measured: escalate answered
    // {granted:'write'} while isLocked() was true), so any door that trusted
    // the verdict saw a permission the operator had just revoked. A lock the
    // escalation path ignores is not a lock. Existing authority above still
    // applies; this only refuses NEW grants.
    if (_locked) {
        return { denied: scope, reason: 'locked' };
    }

    // Force grant (admin only) - bypasses whitelist, no TTL
    if (options.autoGrant) {
        grant(taskId, scope);
        return { granted: scope };
    }

    const auditEntry = {
        time: Date.now(),
        kind: 'escalation',
        taskId, scope, service,
        reason: options.reason || null,
        outcome: null // filled below: granted | denied | pending
    };

    _emit('sudo:escalation_requested', {
        taskId, scope, service,
        ttl: options.ttl ?? policy.maxTTL,
        policy: policy.allowedScopes
    });
    const _mm = _m();
    if (_mm) {
        _mm.inc('vant_sudo_escalations_total', { outcome: 'requested' });
        var _escTimer = _mm.startTimer('vant_sudo_escalation_duration_ms', {});
    }

    // (3b) Per-escalation rate limit: same task+scope+service may only
    // escalate RATE_MAX_PER_WINDOW times per window (auto-approve brute-force
    // guard). Not applied to already-authorized no-op requests above.
    const rate = _checkEscalationRate(taskId, scope, service);
    if (!rate.allowed) {
        auditEntry.outcome = 'denied';
        auditEntry.deniedReason = rate.reason;
        _appendAuditLog(auditEntry);
        _emit('sudo:escalation_denied', { taskId, scope, service, reason: rate.reason });
        const _mm = _m(); if (_mm) _mm.inc('vant_sudo_escalations_total', { outcome: 'denied', reason: 'rate_limited' });
        return { denied: scope, reason: rate.reason };
    }

    // Whitelist: service must be allowed to request this scope
    if (!policy.allowedScopes.includes(scope)) {
        auditEntry.outcome = 'denied';
        auditEntry.deniedReason = 'not_in_whitelist';
        _appendAuditLog(auditEntry);
        _emit('sudo:escalation_denied', { taskId, scope, service, reason: 'not_in_whitelist' });
        const _mm = _m(); if (_mm) _mm.inc('vant_sudo_escalations_total', { outcome: 'denied', reason: 'not_in_whitelist' });
        return { denied: scope, reason: 'not_in_whitelist' };
    }

    // TTL capped by policy. The wall stamp survives for callers and audit rows;
    // the monotonic deadline is what `can()` compares.
    const ttl = Math.min(options.ttl ?? policy.maxTTL, policy.maxTTL);
    const expiresAt = clock.nowWall() + ttl;
    const expiresAtMono = _now() + ttl;
    const clockSource = clock.source();

    const finishGrant = (auto) => {
        // Record ONLY a TTL grant - not a static scope - so expiry is exact
        // (no 30s revoke window) and can() is purely time-bounded.
        if (!_grants.has(taskId)) _grants.set(taskId, new Map());
        _grants.get(taskId).set(scope, { service, expiresAt, expiresAtMono, _clockSource: clockSource, auto, revalidations: 0 });
        auditEntry.outcome = 'granted';
        auditEntry.auto = auto;
        auditEntry.expiresAt = expiresAt;
        _appendAuditLog(auditEntry);
        _emit('sudo:escalation_granted', { taskId, scope, service, ttl, auto, expiresAt });
        if (typeof _escTimer === 'function') _escTimer();
        const _mg = _m(); if (_mg) {
            _mg.inc('vant_sudo_escalations_total', { outcome: 'granted', service });
            _gaugeActive();
        }
        return auto ? { granted: scope, expiresAt, auto: true } : { granted: scope, expiresAt };
    };

    // Auto-approve path
    if (policy.autoApprove.includes(scope)) {
        return finishGrant(true);
    }

    // Callback path
    if (policy.requiresCallback.includes(scope)) {
        if (typeof options.callback === 'function') {
            const approved = await new Promise(resolve => {
                options.callback(
                    { task: taskId, scope, service, reason: options.reason || '', time: Date.now() },
                    resolve
                );
            });
            if (approved) {
                return finishGrant(false);
            }
            auditEntry.outcome = 'denied';
            auditEntry.deniedReason = 'callback_denied';
            _appendAuditLog(auditEntry);
            _emit('sudo:escalation_denied', { taskId, scope, service, reason: 'callback_denied' });
            return { denied: scope, reason: 'callback_denied' };
        }
        auditEntry.outcome = 'denied';
        auditEntry.deniedReason = 'callback_required';
        _appendAuditLog(auditEntry);
        _emit('sudo:escalation_denied', { taskId, scope, service, reason: 'callback_required' });
        return { denied: scope, reason: 'callback_required' };
    }

    // Queue pending (neither auto-approve nor callback-required)
    auditEntry.outcome = 'pending';
    _appendAuditLog(auditEntry);
    if (task) {
        task.escalated.push({ task: taskId, scope, service, reason: options.reason || '', time: Date.now() });
    }
    return { pending: scope, expiresAt };
}

/**
 * Manual revalidation check - extend an unexpired/expired grant if the
 * service policy allows revalidation (prd-sudo.md §4)
 */
function revalidateEscalation(taskId, scope) {
    const grants = _grants.get(taskId);
    if (!grants || !grants.has(scope)) return { revalidated: false, reason: 'no_grant' };

    const g = grants.get(scope);
    const policy = ESCALATION_WHITELIST[g.service] || ESCALATION_WHITELIST.default;
    if (!policy.revalidate) return { revalidated: false, reason: 'not_revalidatable' };

    g.expiresAt = clock.nowWall() + policy.maxTTL;
    g.expiresAtMono = _now() + policy.maxTTL;
    g._clockSource = clock.source();
    delete g._suspendAtMono;
    g.revalidations++;
    _emit('sudo:escalation_revalidated', {
        taskId, scope, service: g.service,
        newExpiresAt: g.expiresAt, revalidationCount: g.revalidations
    });
    const _me = _m(); if (_me) _me.inc('vant_sudo_revalidations_total', { outcome: 'extended' });
    return { revalidated: true, expiresAt: g.expiresAt };
}

/**
 * Revalidate one expired grant (prd-sudo.md §5 + §12 health checks).
 * - revalidate: true + registered health probe → extend ONLY if probe passes,
 *   otherwise revoke with reason 'health_check_failed'
 * - revalidate: true without probe → extend (plain TTL revalidation)
 * - revalidate: false → revoke
 * Async because health probes are; never throws into the timer loop.
 */
async function _revalidateGrantOnce(taskId, scope, grants, g) {
    if (g._checking) return;
    g._checking = true;
    try {
        const policy = ESCALATION_WHITELIST[g.service] || ESCALATION_WHITELIST.default;
        const hc = _healthChecks.get(g.service);
        if (g.auto && policy.revalidate) {
            if (hc) {
                const r = await _runCheck(hc);
                if (grants.get(scope) !== g) return; // revoked/reset while probing
                if (!r.healthy) {
                    grants.delete(scope);
                    _dropEmptyGrantRow(taskId);
                    _emit('sudo:escalation_expired', {
                        taskId, scope, service: g.service,
                        reason: 'health_check_failed', detail: r.detail
                    });
                    const _mh = _m(); if (_mh) {
                        _mh.inc('vant_sudo_revalidations_total', { outcome: 'health_check_failed', service: g.service });
                        _gaugeActive();
                    }
                    return;
                }
            }
            g.expiresAt = clock.nowWall() + policy.maxTTL;
            g.expiresAtMono = _now() + policy.maxTTL;
            g._clockSource = clock.source();
            delete g._suspendAtMono;
            g.revalidations++;
            _emit('sudo:escalation_revalidated', {
                taskId, scope, service: g.service,
                newExpiresAt: g.expiresAt, revalidationCount: g.revalidations
            });
            const _mt = _m(); if (_mt) _mt.inc('vant_sudo_revalidations_total', { outcome: 'extended' });
        } else {
            grants.delete(scope);
            _dropEmptyGrantRow(taskId);
            _emit('sudo:escalation_expired', { taskId, scope, service: g.service });
            const _mt = _m(); if (_mt) {
                _mt.inc('vant_sudo_revalidations_total', { outcome: 'expired' });
                _gaugeActive();
            }
        }
    } finally {
        delete g._checking;
    }
}

/**
 * Background revalidation loop (default 30s, prd-sudo.md §5):
 * - revalidate: true services → extend expiresAt (gated by service health
 *   checks when registered, prd-sudo.md §12)
 * - revalidate: false services → revoke the grant (and the static scope it added)
 */
function startRevalidationLoop(intervalMs = REVALIDATE_INTERVAL_MS) {
    if (_revalidateTimer) return { running: true, intervalMs };

    // 0.8.6: registered with boot's timer lifecycle (was bare setInterval)
    const _bootMod = (() => { try { return require('./boot'); } catch (e) { return null; } })();
    const _revalidateTick = () => {
        const trust = _clockTrust('a sudo grant revalidation tick');
        if (!trust.trusted) {
            _clockRefusals++;
            if (trust.details && trust.details.direction === 'forward') {
                for (const grants of _grants.values()) {
                    for (const g of grants.values()) _suspendGrantForForwardJump(g);
                }
            }
            return;
        }
        const monoNow = _now();
        const wallNow = clock.nowWall();
        for (const [taskId, grants] of _grants) {
            for (const [scope, g] of grants) {
                _rebaseSuspendedGrant(g, monoNow);
                if (_grantIsLive(g, monoNow, wallNow)) continue;
                if (g._checking) continue; // probe in flight from a previous tick
                // Fire-and-forget: health probes are async, the tick stays sync
                // (boot's registerTimer expects a plain function).
                Promise.resolve(_revalidateGrantOnce(taskId, scope, grants, g)).catch(() => {});
            }
        }
    };
    if (_bootMod && _bootMod.registerTimer) {
        _bootMod.registerTimer('sudo.revalidate', _revalidateTick, intervalMs, { unref: true });
        _revalidateTimer = true; // handled by boot registry
    } else {
        _revalidateTimer = setInterval(_revalidateTick, intervalMs);
        // Never keep the process alive just for the loop
        if (_revalidateTimer.unref) _revalidateTimer.unref();
    }
    return { running: true, intervalMs };
}

function stopRevalidationLoop() {
    if (_revalidateTimer) {
        // 0.8.6: timer lives in boot's registry when available
        const _bootMod = (() => { try { return require('./boot'); } catch (e) { return null; } })();
        if (_bootMod && _bootMod.unregisterTimer) _bootMod.unregisterTimer('sudo.revalidate');
        else if (typeof _revalidateTimer === 'object' && _revalidateTimer) clearInterval(_revalidateTimer);
        _revalidateTimer = null;
    }
    return { running: false };
}

/**
 * Get TTL grants for a task (inspection/testing)
 */
function getGrants(taskId) {
    const grants = _grants.get(taskId);
    if (!grants) return {};
    const out = {};
    for (const [scope, g] of grants) {
        const { expiresAtMono, _clockSource, _suspendAtMono, ...publicRow } = g;
        out[scope] = publicRow;
    }
    return out;
}

/**
 * Calculate permission level (0-10)
 */
function calculateLevel(scopes) {
    let level = 0;
    const scopeArray = scopes instanceof Set ? Array.from(scopes) : scopes;

    if (scopeArray.includes('admin')) level = 10;
    else if (scopeArray.includes('sudo')) level = 8;
    else if (scopeArray.includes('spawn')) level = 7;
    else if (scopeArray.includes('exec')) level = 6;
    else if (scopeArray.includes('network')) level = 5;
    else if (scopeArray.includes('write')) level = 3;
    else if (scopeArray.includes('read')) level = 1;

    return level;
}

/**
 * Get available scopes
 */
function getScopes() {
    return Array.from(ALL_SCOPES);
}

/**
 * List tasks
 */
function listTasks() {
    return { tasks: Array.from(_tasks.keys()).map(id => ({
        id,
        scopes: Array.from(_tasks.get(id).scopes),
        level: _tasks.get(id).level,
        history: _tasks.get(id).history.length
    })) };
}

/**
 * Log action
 */
function _log(taskId, action, data) {
    const task = _tasks.get(taskId);
    if (task) {
        task.history.push({ action, data, time: Date.now() });
        if (task.history.length > 100) task.history.shift();
    }
}

/**
 * Track usage (context-aware)
 */
function used(taskId, action) {
    const task = _tasks.get(taskId);
    if (task) {
        task.history.push({ action, time: Date.now() });
    }
}

/**
 * Suggest based on history
 */
function suggest(taskId) {
    const task = _tasks.get(taskId);
    if (!task) return { suggestions: [] };

    const history = task.history;
    const counts = {};

    history.forEach(h => {
        const action = h.action || h.data?.scope || 'unknown';
        counts[action] = (counts[action] || 0) + 1;
    });

    // Suggest scopes based on usage
    const suggestions = [];
    if (counts['shell.exec'] > 5) suggestions.push({ scope: 'exec', reason: 'frequently executes shell' });
    if (counts['network.fetch'] > 3) suggestions.push({ scope: 'network', reason: 'frequently makes HTTP requests' });
    if (counts['brain.write'] > 2) suggestions.push({ scope: 'write', reason: 'frequently writes to brain' });

    return { task: taskId, suggestions };
}

/**
 * Lock sudo
 */
function lock() {
    _locked = true;
    return { locked: true };
}

/**
 * Unlock sudo
 */
function unlock() {
    _locked = false;
    return { unlocked: true };
}

/**
 * Is locked
 */
function isLocked() {
    return _locked;
}

/**
 * Delete task
 */
function deleteTask(taskId) {
    _tasks.delete(taskId);
    _grants.delete(taskId);
    _callbacks.delete(taskId);
    return { deleted: taskId };
}

/**
 * Clear all
 */
function reset() {
    _tasks = new Map();
    _grants = new Map();
    _callbacks = new Map();
    _rateCounts.clear();
    _healthChecks = new Map();
    _locked = false;
    const _mx = _m(); if (_mx) _mx.setGauge('vant_sudo_grants_active', 0, { layer: 'sudo' });
    return { reset: true };
}

/** (prd-sudo: metrics) Aggregated sudo metrics: registry snapshot + live
 * grant count per task/service. In-process by design. */
function getSudoMetrics() {
    const m = _m();
    let grantsActive = 0;
    const byTask = {};
    for (const [tid, grants] of _grants) {
        grantsActive += grants.size;
        byTask[tid] = grants.size;
    }
    const byService = {};
    for (const [, grants] of _grants) {
        for (const [, g] of grants) byService[g.service] = (byService[g.service] || 0) + 1;
    }
    return {
        grantsActive,
        byTask,
        byService,
        registry: m ? m.snapshot() : { counters: [], gauges: [], histograms: [] }
    };
}

module.exports = {
    getSudoMetrics,
    createTask,
    getTask,
    can,
    grant,
    revoke,
    escalate,
    calculateLevel,
    getScopes,
    listTasks,
    used,
    suggest,
    lock,
    unlock,
    isLocked,
    deleteTask,
    reset,
    // Whitelist-governed escalation (prd-sudo.md)
    ESCALATION_WHITELIST,
    revalidateEscalation,
    startRevalidationLoop,
    stopRevalidationLoop,
    getGrants,
    grantStats,
    // Persistent escalation audit + rate limiting (prd-sudo.md)
    getEscalationAuditLog,
    // Service health checks for revalidation (prd-sudo.md §12)
    registerHealthCheck,
    unregisterHealthCheck,
    getHealthChecks,
    runHealthChecks,
    // Escalation templates (prd-sudo.md)
    defineTemplate,
    getTemplate,
    listTemplates,
    deleteTemplate,
    applyTemplate,
    // Policies as code (prd-sudo.md)
    loadPolicies,
    resetPolicies,
    getPoliciesStatus,
    // (vant#637) the clock refusal seam and its census
    _resetClockGuard,
    clockRefusals,
    getLayerStatus: () => ({ name: 'Sudo', type: 'sudo', version: require('./version'), enabled: true }),

    // Multibrain
};


// (K8-row) bind the witness doors onto the public surface (see
// sudo-kernel-witness.js); a separate require keeps the kernel wiring out
// of the sudo flows: adoption = registration + verb wiring, never a rewrite.
try {
    const sudoKernelWitness = require('./sudo-kernel-witness');
    module.exports.kernelCensus = sudoKernelWitness.sudoCensus;
    module.exports.sudoWitnessSucceed = sudoKernelWitness.sudoWitnessSucceed;
    module.exports.SUDO_WIRED_VERBS = sudoKernelWitness.SUDO_WIRED_VERBS;
} catch (_e) { /* the witness is optional by construction */ }
