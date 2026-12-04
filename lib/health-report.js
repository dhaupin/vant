/**
 * Deep health report (issues #450, #443, #451, #452) - ONE structured verdict.
 *
 * `vant health` printed emoji lines for humans and nothing else, so a
 * container healthcheck, a cron or a dashboard could read only the exit code
 * and never tell WHICH check failed. This module computes the same deep
 * checks as `vant health` as data:
 *
 *   { ok, version, generatedAt, brainPath, brainSource, checks: [
 *       { id, status: 'ok'|'warn'|'fail', detail, data? }
 *   ] }
 *
 * `ok` is false when any check is 'fail'. 'warn' is a finding that does not
 * fail the exit contract (a missing .env on a fresh install, an allow-by-
 * default sandbox, a never-backed-up brain): honest, but not "broken".
 *
 * Consumers:
 *   - bin/health.js --json     (the CLI contract)
 *   - lib/server.js /health?deep=1  (the same shape over HTTP, #452)
 *
 * The module never throws for a probe failure: a check that cannot be run is
 * a 'warn' row naming why, so one broken lib can never blank the report.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const VERSION = require('../package.json').version;

function _row(id, status, detail, data) {
    const row = { id, status, detail };
    if (data !== undefined) row.data = data;
    return row;
}

/** The libraries' resolver order (issue #451): VANT_BRAIN > state.json > default. */
function _resolveBrain() {
    try {
        const brain = require('./brain');
        const resolved = typeof brain.getBrainPathSource === 'function'
            ? brain.getBrainPathSource()
            : { path: brain.getBrainPath(), source: 'default', detail: null };
        return { path: resolved.path, source: resolved.source, detail: resolved.detail || null };
    } catch (e) {
        return { path: 'models/private', source: 'fallback', detail: e.message };
    }
}

function _countFiles(dir) {
    let n = 0;
    const walk = (d) => {
        for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
            if (ent.isDirectory()) walk(path.join(d, ent.name));
            else n++;
        }
    };
    try { walk(dir); } catch (e) { return 0; }
    return n;
}

function _brainCheck(brainPath) {
    // (pass 89, prime #111) template markers are NOT the definition of
    // "initialized": any content means the brain is in use.
    const content = _countFiles(brainPath);
    const exists = fs.existsSync(brainPath);
    if (!exists) {
        return _row('brain', 'fail', 'Brain not initialized: ' + brainPath + ' does not exist (run `vant start` once to seed it)');
    }
    if (content === 0) {
        return _row('brain', 'fail', 'Brain not initialized: ' + brainPath + ' is empty (run `vant start` once to seed it)');
    }
    return _row('brain', 'ok', 'Brain has ' + content + ' content file(s) at ' + brainPath, { files: content });
}

function _integrityCheck(brainPath) {
    const { BrainVerifier } = require('./state/brain-verify');
    const bv = new BrainVerifier(brainPath);
    const v = bv.verify();
    if (v.ok) return _row('brain-integrity', 'ok', 'verified against the last anchor');
    if (v.lastAnchored === null) {
        return _row('brain-integrity', 'warn', 'no anchor recorded yet - nothing to verify against');
    }
    return _row('brain-integrity', 'fail', 'DIVERGED from the last anchor: ' + (v.divergence || 'content changed'));
}

function _backupCheck() {
    const staleness = require('./backup-staleness');
    const report = staleness.stalenessReport();
    const findings = (report.brains || []).filter((b) => b.status === 'NEVER' || b.status === 'STALE');
    if (report.ledgerError) {
        return _row('backup', 'warn', 'backup receipt ledger unreadable (' + report.ledgerError + ') - treat every brain as NEVER');
    }
    if (findings.length === 0) {
        return _row('backup', 'ok', 'every brain in the stack has a recent backup', { brains: (report.brains || []).length });
    }
    return _row('backup', 'warn', findings.map((b) => b.brain + ': ' + b.status + (b.ageHuman ? ' (' + b.ageHuman + ')' : '')).join('; '),
        { findings: findings.map((b) => ({ brain: b.brain, status: b.status })) });
}

function _sandboxCheck() {
    const sandbox = require('./sandbox');
    const posture = sandbox.capabilityPosture();
    if (posture.source === 'unknown') {
        return _row('sandbox', 'warn', 'sandbox posture unavailable: ' + (posture.error || 'unknown error'));
    }
    if (posture.enforcing) {
        const on = Object.entries(posture.capabilities).filter(([, allowed]) => allowed).map(([name]) => name);
        return _row('sandbox', 'ok', 'enforcing (configured): ' + (on.length ? on.join(', ') : 'nothing allowed'), posture);
    }
    if (posture.source === 'durable-grants') {
        return _row('sandbox', 'warn', 'allow-by-default, widened by ' + posture.grants + ' durable grant(s) - configure sandbox capabilities to enforce', posture);
    }
    return _row('sandbox', 'warn', 'allow-by-default: capabilities are NOT enforcing - grant them with `vant org grant --capabilities canWrite` (durable: add --persist)', posture);
}

function _lockCheck() {
    const brainLock = require('./brain-lock');
    const status = brainLock.brainLockStatus();
    if (status && status.valid) {
        return _row('lock', 'ok', 'lease held by ' + status.agentId + ' (' + status.age + 'ms old)');
    }
    return _row('lock', 'ok', 'no active lease (the brain is free to write)');
}

function _debrisCheck() {
    const rep = require('./storage').sweepTemps({ dryRun: true });
    if (rep.found.length === 0) {
        return _row('debris', 'ok', 'no stranded write temps (' + rep.scanned + ' files scanned)');
    }
    return _row('debris', 'warn', rep.found.length + ' stranded temp file(s) (' + rep.scanned + ' scanned) - run `vant health --sweep`',
        { found: rep.found.length, scanned: rep.scanned });
}

function _migrationCheck() {
    const migrations = require('./migrations');
    const s = migrations.status();
    const legacy = (s.pending || []).find((p) => p.id === 'legacy.multibrain-import');
    if (legacy) {
        return _row('migration', 'warn', 'OLD-STYLE BRAIN (pre-multi-brain layout) - run `vant migrate`');
    }
    return _row('migration', 'ok', 'no pending migrations');
}

/**
 * Collect the deep report.
 *
 * @param {object} [options] - { brainPath } to measure a specific tree
 *                            (tests and tooling; default: the active brain)
 * @returns {{ok: boolean, version: string, generatedAt: string,
 *            brainPath: string, brainSource: string,
 *            checks: Array<{id: string, status: string, detail: string}>}}
 */
function collect(options = {}) {
    const resolved = options.brainPath
        ? { path: options.brainPath, source: 'explicit', detail: null }
        : _resolveBrain();

    const checks = [];
    const guarded = (id, fn) => {
        try {
            const row = fn();
            checks.push(row && row.id ? row : _row(id, 'warn', 'check returned no verdict'));
        } catch (e) {
            checks.push(_row(id, 'warn', 'check unavailable: ' + e.message));
        }
    };

    guarded('brain', () => _brainCheck(resolved.path));
    guarded('brain-integrity', () => _integrityCheck(resolved.path));
    guarded('backup', _backupCheck);
    guarded('config', () => (fs.existsSync('config.ini')
        ? _row('config', 'ok', 'config.ini exists')
        : _row('config', 'warn', 'config.ini not found (run `vant init` to write it)')));
    guarded('env', () => (fs.existsSync('.env')
        ? _row('env', 'ok', '.env exists')
        : _row('env', 'warn', '.env not found (run `vant init` for the skeleton; secrets live there)')));
    guarded('sandbox', _sandboxCheck);
    guarded('lock', _lockCheck);
    guarded('debris', _debrisCheck);
    guarded('migration', _migrationCheck);

    return {
        ok: checks.every((c) => c.status !== 'fail'),
        version: VERSION,
        generatedAt: new Date().toISOString(),
        brainPath: resolved.path,
        brainSource: resolved.source,
        checks
    };
}

module.exports = { collect, VERSION };
