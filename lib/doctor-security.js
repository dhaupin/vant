/**
 * `vant doctor --security` — an operator self-check of the hardening posture
 * (vant#577).
 *
 * WHY THIS EXISTS: every hardening page in this repo describes a posture, and
 * an operator has no way to ask "is THIS install in that posture". `vant health`
 * answers "does the runtime work"; this module answers "is it safe to leave
 * running". The two are different questions, and a green health line has never
 * implied a hardened install.
 *
 * THE SHAPE: one row per check,
 *
 *   { id, severity, status, detail, remedy }
 *
 *   status  ok | warn | fail | unknown    (the tri-state of vant#609, plus ok)
 *   remedy  one line the operator can run or read right now
 *
 * `unknown` is first class and is never reported as ok. A check that could not
 * read its input (no config, an unreadable ledger, a module that threw) says so
 * and drags the overall verdict to `unknown`. That is the existing law in
 * `lib/health-verdict.js`, reused here rather than re-implemented: the ranking
 * is fail > unknown > warn > ok.
 *
 * EXIT CODES (the one place this module differs from `vant health`, on purpose):
 *
 *   ok / warn -> 0    a warn is a finding on a working install (no `.env` yet,
 *                     allow-by-default sandbox). Failing on it would fail every
 *                     first run, the same call `health-verdict` documents.
 *   fail      -> 1    the install cannot do what it claims
 *   unknown   -> 2    we could not measure it. A DIFFERENT code from 1 so a
 *                     script can tell "bad" from "blind"; `vant health` folds
 *                     both to 1 because it is read by a human or by `vant start`.
 *
 * WHAT IT DOES NOT DO: it does not fix anything, does not write, does not
 * contact the network, and does not grade anything it cannot read. Every check
 * names in `CHECKS[].reads` exactly what it looked at, and the docs page lists
 * the things it deliberately does not check.
 *
 * Pure split, for the pins: `collect()` is the only I/O, `evaluate(facts)` is a
 * pure function over a plain object, `summarise(rows)` is pure. A test drives
 * `evaluate` with fixtures and never touches the real tree.
 *
 * @module doctor-security
 */

'use strict';

const fs = require('fs');
const path = require('path');
const primitives = require('./primitives');

const healthVerdict = require('./health-verdict');

const SCHEMA = 'vant.doctor-security/1';

/**
 * Where an operator reads more: the pages on the repo, which resolve from any
 * install (repo doc paths do not ship in the npm tarball).
 */
const DOCS_URL = Object.freeze({
    limits: 'https://github.com/dhaupin/vant/blob/axolotl/docs/operations/limits.md',
    encryption: 'https://github.com/dhaupin/vant/blob/axolotl/docs/security/encryption.md',
    brainHistory: 'https://github.com/dhaupin/vant/blob/axolotl/docs/security/brain-history.md',
    environment: 'https://github.com/dhaupin/vant/blob/axolotl/docs/security/environment.md',
    modelOutputLaw: 'https://github.com/dhaupin/vant/blob/axolotl/docs/security/model-output-law.md'
});

/** Severity is about what the finding lets an attacker do, not about the code. */
const SEVERITIES = Object.freeze(['critical', 'high', 'medium', 'low']);

/**
 * The check catalogue. Order is report order; `reads` is what the check
 * consulted, so an operator can argue with the answer instead of trusting it.
 */
const CHECKS = Object.freeze([
    {
        id: 'rest-bind-exposure',
        severity: 'critical',
        reads: 'config.serverBind(), config.serverCert()',
        question: 'Is the REST door reachable from another host, and with TLS?'
    },
    {
        id: 'rest-plaintext',
        severity: 'high',
        reads: 'config.serverCert(), config.serverInsecure(), the bind address',
        question: 'Is traffic on a non-loopback bind plaintext HTTP?'
    },
    {
        id: 'auth-door',
        severity: 'high',
        reads: 'config.authPosture() (VANT_AUTH_KEY, the deprecated aliases, brain config)',
        question: 'Does a transport door accept a request without a key?'
    },
    {
        id: 'secret-file-permissions',
        severity: 'high',
        reads: 'the mode of .env and config.ini, and whether each holds a secret-shaped line',
        question: 'Can another local user read this install\'s secrets?'
    },
    {
        id: 'operator-grant',
        severity: 'high',
        reads: 'config.loadBrainConfig() -> orgchart.operatorScopes',
        question: 'Is there a persisted operator grant, and does it include write?'
    },
    {
        id: 'audit-chain',
        severity: 'critical',
        reads: 'audit.verify() (digests, chain links, tamper status)',
        question: 'Does the audit ledger still match its own digests?'
    },
    {
        id: 'audit-anchor',
        severity: 'medium',
        reads: 'audit.readHead() and its VANT_AUDIT_HEAD_SECRET (or legacy VANT_TOKEN_SECRET fallback) key source',
        question: 'Can a deleted ledger row be detected (the head anchor), and is its MAC key separate from bearer tokens?'
    },
    {
        id: 'sandbox-posture',
        severity: 'medium',
        reads: 'sandbox.capabilityPosture()',
        question: 'Are capabilities enforced, or allow-by-default?'
    },
    {
        id: 'uncapped-surfaces',
        severity: 'low',
        reads: 'limits.UNCAPPED',
        question: 'Which payload surfaces carry no cap?'
    },
    {
        id: 'brain-at-rest',
        severity: 'high',
        reads: 'VANT_STORAGE_ENCRYPT (1/required), VANT_STORAGE_KEY, the prefixes of brain, state, audit and snapshot files',
        question: 'Are brain files encrypted at rest, and is the key present?'
    },
    {
        id: 'crew-signatures',
        severity: 'high',
        reads: 'crewBus.status().signatures (or VANT_CREW_SIGNATURES) and the registered peers',
        question: 'Does the crew bus refuse an envelope from a peer whose key is not pinned?'
    },
    {
        id: 'brain-history',
        severity: 'high',
        reads: 'VANT_BRAIN_HISTORY_REQUIRED, VANT_BRAIN_TRUSTED_SIGNERS, VANT_BRAIN_HISTORY_BASE and git signatures over commits touching models/',
        question: 'Are commits touching models/ signed by a pinned trusted signer (a second write gate between git and the runtime)?'
    },
    {
        id: 'audit-head-strict',
        severity: 'medium',
        reads: 'VANT_AUDIT_HEAD_REQUIRE_DEDICATED',
        question: 'Does the audit-head policy refuse the shared VANT_TOKEN_SECRET fallback?'
    },
    {
        id: 'gate-strict',
        severity: 'medium',
        reads: 'VANT_GATE_STRICT',
        question: 'Do untouched or missing standalone sandbox gates fail closed?'
    },
    {
        id: 'memory-strict',
        severity: 'medium',
        reads: 'VANT_MEMORY_REQUIRE_EXPECT_REV',
        question: 'Do memory writes require expectRev instead of last-wins?'
    },
    {
        id: 'model-gateway',
        severity: 'high',
        reads: 'VANT_MODEL_GATEWAY_REQUIRED',
        question: 'Is self-attested model provenance refused in favor of response-bound gateway or provider attestations?'
    },
    {
        id: 'known-gaps-page',
        severity: 'low',
        reads: 'docs/security/known-gaps.md (row count)',
        question: 'Are the known gaps still stated, or did the page vanish?'
    }
]);

const STATUS_SET = Object.freeze(['ok', 'warn', 'fail', 'unknown']);

/** Build one report row. Exported for the pins; a row shape that drifts is a bug. */
function row(id, severity, status, detail, remedy) {
    const s = STATUS_SET.includes(status) ? status : 'unknown';
    return Object.freeze({
        id,
        severity: SEVERITIES.includes(severity) ? severity : 'medium',
        status: s,
        detail: String(detail == null ? '' : detail),
        remedy: String(remedy == null ? '' : remedy)
    });
}

/** True for an address that only this host can reach. */
function isLoopback(bind) {
    if (typeof bind !== 'string' || !bind.trim()) return null; // unknown, not false
    const b = bind.trim().toLowerCase();
    if (b === 'localhost' || b === '::1' || b === '[::1]') return true;
    if (b === '0.0.0.0' || b === '::' || b === '') return false;
    return /^127\./.test(b);
}

/** Table rows of a markdown file, header and separator excluded. */
function markdownRows(text) {
    return String(text).split('\n').filter((l) => /^\|/.test(l) && !/^\|\s*-/.test(l)).length - 1;
}

// ---------------------------------------------------------------- pure checks ---

/**
 * Grade the bind and the certificate.
 * A non-loopback bind without TLS is the one shape that puts a plaintext,
 * unauthenticated-by-default control plane on the network.
 */
function checkRestBind(facts) {
    const loop = isLoopback(facts && facts.bind);
    if (loop === null) {
        return row('rest-bind-exposure', 'critical', 'unknown',
            'no bind address was readable (config.serverBind() answered nothing)',
            'check `vant config get server.bind` and VANT_SERVER_BIND');
    }
    if (loop) {
        return row('rest-bind-exposure', 'critical', 'ok',
            'bound to ' + facts.bind + ' (this host only)', 'none');
    }
    if (facts.cert) {
        return row('rest-bind-exposure', 'critical', 'warn',
            'bound to ' + facts.bind + ' (reachable from the network) with TLS from ' + facts.cert,
            'keep the port behind a firewall or a reverse proxy; publish 127.0.0.1:3456:3456 in docker');
    }
    return row('rest-bind-exposure', 'critical', 'fail',
        'bound to ' + facts.bind + ' with no TLS: the door is reachable from the network in plaintext',
        'bind 127.0.0.1 (VANT_SERVER_BIND=127.0.0.1) or set VANT_SERVER_CERT/VANT_SERVER_KEY');
}

/** Grade plaintext HTTP on a wide bind. Loopback plaintext is the documented default. */
function checkRestPlaintext(facts) {
    const loop = isLoopback(facts && facts.bind);
    if (loop === null) {
        return row('rest-plaintext', 'high', 'unknown',
            'no bind address was readable, so the transport cannot be graded',
            'check `vant config get server.bind`');
    }
    if (facts.cert) {
        return row('rest-plaintext', 'high', 'ok',
            'TLS is configured (' + facts.cert + ')', 'none');
    }
    if (loop) {
        return row('rest-plaintext', 'high', 'ok',
            'plaintext HTTP on loopback only - allowed by the lib/server.js rule and not exposed',
            'none');
    }
    if (facts.plaintextOptIn) {
        return row('rest-plaintext', 'high', 'warn',
            'plaintext accepted on ' + facts.bind + ' because VANT_SERVER_INSECURE=1',
            'unset VANT_SERVER_INSECURE and terminate TLS at a proxy in front of the door');
    }
    return row('rest-plaintext', 'high', 'fail',
        'plaintext HTTP on a non-loopback bind (' + facts.bind + ') with no opt-in',
        'set VANT_SERVER_CERT/VANT_SERVER_KEY, or bind 127.0.0.1 and use a TLS proxy');
}

/** Grade the auth posture of the transport doors. */
function checkAuthDoor(facts) {
    const auth = facts && facts.auth;
    if (!auth || typeof auth.keyed !== 'boolean') {
        return row('auth-door', 'high', 'unknown',
            'the auth posture could not be resolved (config.authPosture() answered nothing)',
            'run `vant config auth` and check VANT_AUTH_KEY');
    }
    const loop = isLoopback(facts.bind);
    // A KEY IS NOT A CLOSED DOOR. `lib/server.js` authenticates only when
    // server.authRequired is set and the MCP door only when mcp.requireKey is.
    // Reading key presence as enforcement reported "doors require a key" on an
    // install whose POST /call answered anyone (measured on the 0.8.6 image,
    // T1272-VANT-M5XBJ), which is the fail-open direction of a doctor row.
    const restRequired = auth.restRequired === true;
    const mcpRequired = auth.mcpRequired === true;
    if (auth.keyed && (restRequired || mcpRequired)) {
        const closed = [restRequired ? 'REST' : null, mcpRequired ? 'MCP' : null].filter(Boolean).join(' and ');
        return row('auth-door', 'high', 'ok',
            closed + ' door requires a key (source: ' + (auth.source || 'unknown') + ')', 'none');
    }
    if (auth.keyed) {
        return row('auth-door', 'high', 'warn',
            'a key is configured (source: ' + (auth.source || 'unknown') + ') but no door requires it: '
                + 'POST /call answers anyone who can reach ' + (loop ? 'this host' : String(facts.bind || 'the door')),
            'set VANT_SERVER_AUTH_REQUIRED=1 (REST, x-api-key) and/or VANT_MCP_REQUIRE_KEY=1 (MCP), or bind 127.0.0.1');
    }
    if (loop === true) {
        return row('auth-door', 'high', 'warn',
            'no auth key: the doors run the local dev posture, and the bind is loopback-only',
            'set VANT_AUTH_KEY plus VANT_SERVER_AUTH_REQUIRED=1 (and/or VANT_MCP_REQUIRE_KEY=1) before exposing the door to anything but this host');
    }
    return row('auth-door', 'high', 'fail',
        'no auth key AND a non-loopback bind: the door answers anyone who can reach it',
        'set VANT_AUTH_KEY plus VANT_SERVER_AUTH_REQUIRED=1 (and/or VANT_MCP_REQUIRE_KEY=1), or bind 127.0.0.1');
}

/**
 * Grade file modes. A `.env` that another local user can read is a leaked
 * signing key; `config.ini` is warned about only when it actually holds one.
 */
function checkSecretFilePermissions(facts) {
    const files = (facts && facts.files) || {};
    const names = Object.keys(files);
    if (!names.length) {
        return row('secret-file-permissions', 'high', 'unknown',
            'no file mode was read', 'run `ls -l .env config.ini`');
    }
    const problems = [];
    const absent = [];
    let graded = 0;
    for (const name of names) {
        const f = files[name];
        if (!f || f.present !== true) { absent.push(name); continue; }
        graded += 1;
        if (!Number.isFinite(f.mode)) continue;
        const loose = (f.mode & 0o004) || (f.mode & 0o040); // other or group readable
        if (loose && f.hasSecret) {
            problems.push(name + ' is ' + '0' + (f.mode & 0o777).toString(8) + ' and holds a secret');
        }
    }
    if (problems.length) {
        return row('secret-file-permissions', 'high', 'fail',
            problems.join('; '),
            'chmod 600 .env config.ini (the file is readable by group or other)');
    }
    if (graded === 0) {
        return row('secret-file-permissions', 'high', 'warn',
            'no secret file exists yet (' + absent.join(', ') + ')',
            'run `vant init` - it writes .env with mode 0600');
    }
    return row('secret-file-permissions', 'high', 'ok',
        'secret files are owner-only (' + (Object.keys(files).filter((n) => files[n] && files[n].present).join(', ')) + ')',
        'none');
}

/** Grade the persisted operator grant. */
function checkOperatorGrant(facts) {
    const scopes = facts && facts.operatorScopes;
    if (!Array.isArray(scopes)) {
        return row('operator-grant', 'high', 'unknown',
            'no brain config was readable, so the operator grant cannot be graded',
            'run `vant init` (it persists the grant) or `vant org config --set-operator-scopes read,write,spawn,execute`');
    }
    if (scopes.includes('write')) {
        return row('operator-grant', 'high', 'ok',
            'persisted with scopes ' + scopes.join(','), 'none');
    }
    return row('operator-grant', 'high', 'warn',
        'persisted WITHOUT write (' + (scopes.length ? scopes.join(',') : 'no scopes') + '): a fresh write process can bounce',
        'vant org config --set-operator-scopes read,write,spawn,execute');
}

/** Grade the audit chain. `verify()` already recomputes every digest. */
function checkAuditChain(facts) {
    const a = facts && facts.audit;
    if (!a || a.error) {
        return row('audit-chain', 'critical', 'unknown',
            'the ledger could not be verified: ' + ((a && a.error) || 'no verifier result'),
            'check `models/private/*/.audit.json` permissions, then run `vant health` (its audit section reads the same ledger)');
    }
    if (a.valid !== true) {
        // Name the cause that actually failed. `verify()` is false for several
        // different reasons and this text used to blame the row digests every
        // time, so an operator whose rows all matched (a keyless anchor, a cut
        // tail) was sent to look at the wrong evidence (T1267-VANT-XJP6T).
        const cause = a.brokenTotal
            ? 'verify() says the ledger does not match its digests'
            : a.anchorForged
                ? 'the rows all match but the head anchor does not verify (a signed head is required once an audit-head key exists)'
                : a.truncated
                    ? 'the head anchor is ahead of the ledger (rows are missing from the tail)'
                    : a.anchorMissing
                        ? 'the ledger is chained but its head anchor is missing'
                        : 'verify() says the ledger does not verify';
        return row('audit-chain', 'critical', 'fail',
            cause
            + (a.reason ? ' (' + a.reason + ')' : '')
            + (a.brokenTotal ? ', broken rows: ' + a.brokenTotal : ''),
            'treat the trail as suspect: copy it aside and run `vant audit tamper-status` before any write');
    }
    if (a.tampered === true) {
        return row('audit-chain', 'critical', 'fail',
            'the ledger verifies row by row but was torn and salvaged (rows are missing)',
            'read the tamper journal: `vant audit tamper-status`, then acknowledge it explicitly');
    }
    return row('audit-chain', 'critical', 'ok',
        'verified ' + (a.hashed || 0) + ' hashed rows' + (a.unverified ? ', ' + a.unverified + ' legacy row(s) without a digest' : ''),
        'none');
}

/** Grade the head anchor. Without it, deleting a middle row is invisible. */
function checkAuditAnchor(facts) {
    const anchor = facts && facts.anchor;
    if (anchor === undefined) {
        return row('audit-anchor', 'medium', 'unknown',
            'no anchor reading was collected', 're-run `vant doctor --security --json` (the anchor reading was not collected); a ledger that cannot be read answers `unknown`, never a pass');
    }
    if (!anchor || anchor.present !== true) {
        return row('audit-anchor', 'medium', 'warn',
            'no head anchor: a deleted middle row would verify clean',
            'set VANT_AUDIT_HEAD_SECRET (`vant init` mints one), then mint one with `vant qc` or any refused action (or `vant memory learn <key> <text>`)');
    }
    if (anchor.keyInvalid === true) {
        return row('audit-anchor', 'medium', 'fail',
            'VANT_AUDIT_HEAD_SECRET is invalid: ' + (anchor.keyError || 'malformed or shorter than 16 characters'),
            'set a valid VANT_AUDIT_HEAD_SECRET (at least 16 characters) or unset it to keep the legacy token-secret fallback');
    }
    if (anchor.verified === false) {
        return row('audit-anchor', 'medium', 'fail',
            'the head anchor is present but its MAC does not verify',
            'treat the trail as tampered: `vant audit tamper-status`, then rotate the anchor secret');
    }
    if (anchor.verified === null) {
        return row('audit-anchor', 'medium', 'warn',
            'anchor present (seq ' + anchor.seq + ') but unverifiable: no anchor secret is configured',
            'set VANT_AUDIT_HEAD_SECRET (or VANT_TOKEN_SECRET for the legacy fallback) so the anchor carries a MAC');
    }
    if (anchor.sharedKey === true) {
        return row('audit-anchor', 'medium', 'warn',
            'anchor verified at seq ' + anchor.seq + ' using VANT_TOKEN_SECRET (shared with bearer tokens)',
            'set a distinct VANT_AUDIT_HEAD_SECRET (`vant init` mints one) so a token-secret leak cannot forge the audit head');
    }
    return row('audit-anchor', 'medium', 'ok',
        'anchor verified at seq ' + anchor.seq + (anchor.keySource === 'audit-head' ? ' (dedicated audit-head key)' : ''), 'none');
}

/** Grade the capability posture. */
function checkSandbox(facts) {
    const p = facts && facts.sandbox;
    if (!p || p.source === 'unknown') {
        // `vant config sandbox` was never a command; it printed the generic
        // `vant config get <key>` usage screen. Name real surfaces instead.
        return row('sandbox-posture', 'medium', 'unknown',
            'sandbox posture unavailable: ' + ((p && p.error) || 'no reading'),
            'run `vant doctor --json` and read the `sandbox` field, or `vant config list env` for the VANT_* posture knobs');
    }
    const declaredDeny = Array.isArray(p.declaredDeny) ? p.declaredDeny : [];
    if (declaredDeny.length) {
        // A DECLARED deny is enforced by the capability gate in every process
        // (lib/gate.js): a gated CLI write refuses and names the grant. Report
        // the deny rather than a generic posture, so the operator sees the
        // decision they made and the command that lifts it.
        return row('sandbox-posture', 'medium', 'warn',
            'declared deny enforced by the capability gate: ' + declaredDeny.join(', ')
            + ' refuse a gated CLI write until the grant changes',
            'lift it: `vant org config --set-operator-caps canRead,' + declaredDeny.join(',') + '`');
    }
    // `vant doctor` never boots, so the default sandbox it can see is the
    // unconfigured stub: boot configures an explicit posture from the task
    // scopes before any tool runs. Reporting that as a finding gave every
    // install a warn no command could clear (the old remedy, `vant org grant`,
    // does not set the flag the check reads). What IS worth a warn is a
    // ledger that widened authority with no declared posture behind it.
    const persisted = Array.isArray(facts && facts.operatorCaps) ? facts.operatorCaps : [];
    if (persisted.length) {
        return row('sandbox-posture', 'medium', 'ok',
            'operator capabilities are persisted in config (' + persisted.join(', ') + '): boot applies them widen-only',
            'none');
    }
    if (p.enforcing) {
        return row('sandbox-posture', 'medium', 'ok', 'capabilities are enforced by config', 'none');
    }
    if (p.grants) {
        return row('sandbox-posture', 'medium', 'warn',
            'authority comes from ' + p.grants + ' durable grant(s), not from a declared posture: boot hydrates the ledger, nothing records the intent',
            'declare it: `vant org grant --capabilities ' + (Object.keys(p.capabilities || {}).filter((k) => p.capabilities[k]).join(',') || 'canWrite') + ' --persist`');
    }
    return row('sandbox-posture', 'medium', 'ok',
        'standalone process: the default sandbox is allow-by-default by design; boot configures an explicit posture from the task scopes before any tool runs',
        'none');
}

/** Report the surfaces that carry a payload with no cap (vant#617's census). */
function checkUncapped(facts) {
    const map = facts && facts.uncapped;
    if (!map || typeof map !== 'object') {
        return row('uncapped-surfaces', 'low', 'unknown',
            'the uncapped-surface census was not readable', 'run `node scripts/scan-bounds.js`');
    }
    const names = Object.keys(map);
    if (!names.length) {
        return row('uncapped-surfaces', 'low', 'ok', 'every known payload surface carries a cap', 'none');
    }
    return row('uncapped-surfaces', 'low', 'warn',
        names.length + ' surface(s) carry no cap: ' + names.join(', '),
        'read ' + DOCS_URL.limits + '; a door on one of these is bounded only by its caller');
}

/**
 * Grade at-rest encryption of the brain tree (vant#591).
 * A plaintext brain is the default, so it is a warn, not a fail. An install
 * that ASKS for encryption is held to it: no key is a fail, and a plaintext
 * file under an encryption-on posture is a fail (the migration did not run).
 */
function checkBrainAtRest(facts) {
    const b = facts && facts.brainEncryption;
    if (!b || typeof b.enabled !== 'boolean') {
        return row('brain-at-rest', 'high', 'unknown',
            'the brain-encryption posture could not be read',
            'check VANT_STORAGE_KEY and VANT_STORAGE_ENCRYPT');
    }
    if (b.invalid) {
        return row('brain-at-rest', 'high', 'fail',
            'VANT_STORAGE_ENCRYPT has an invalid value: encryption fails closed as required',
            'set VANT_STORAGE_ENCRYPT to 1, true, required, 0, false, or unset - see ' + DOCS_URL.encryption);
    }
    if (!b.enabled) {
        return row('brain-at-rest', 'high', 'warn',
            'brain files are PLAINTEXT (VANT_STORAGE_ENCRYPT is not 1 or required)',
            'set VANT_STORAGE_KEY, then VANT_STORAGE_ENCRYPT=1 (or required), and seal the tree with '
            + '`vant init --encrypt-existing` - see ' + DOCS_URL.encryption);
    }
    if (!b.keyPresent) {
        return row('brain-at-rest', 'high', 'fail',
            b.required
                ? 'VANT_STORAGE_ENCRYPT=required but VANT_STORAGE_KEY is not set: boot and plaintext writes are refused (STORAGE_ENCRYPT_KEY_REQUIRED)'
                : 'encryption is requested but VANT_STORAGE_KEY is not set: the brain cannot be sealed or opened',
            'set VANT_STORAGE_KEY (any long random string) before the next write');
    }
    if (b.sealed === false) {
        return row('brain-at-rest', 'high', 'fail',
            'encryption is on but an at-rest file is still plaintext: '
            + (b.plaintext ? b.plaintext + ' (the migration has not run)' : 'the migration has not run'),
            'seal it with `vant init --encrypt-existing` (idempotent: it runs brain.migrateAtRest() for you)'
            + ' - see ' + DOCS_URL.encryption);
    }
    if (b.sealed === true) {
        return row('brain-at-rest', 'high', 'ok',
            'brain files are sealed with AES-256-GCM (' + (b.sampled || 'at least one file') + ')', 'none');
    }
    return row('brain-at-rest', 'high', 'warn',
        'encryption is on, but no brain file exists yet to sample',
        'the next brain write will be sealed; run `vant init --encrypt-existing` after an import');
}

/** Grade the signed brain-history gate (T1198-VANT-1FZZ5). */
function checkBrainHistory(facts) {
    const h = facts && facts.brainHistory;
    if (!h || typeof h !== 'object') {
        return row('brain-history', 'high', 'unknown',
            'the signed brain-history posture was not collected',
            'check git and VANT_BRAIN_TRUSTED_SIGNERS; see ' + DOCS_URL.brainHistory);
    }
    if (h.error) {
        return row('brain-history', 'high', 'fail',
            'brain history cannot be verified: ' + h.error,
            'use a regular SSH allowed_signers file in VANT_BRAIN_TRUSTED_SIGNERS and a valid VANT_BRAIN_HISTORY_BASE, or unset the strict gate - see ' + DOCS_URL.brainHistory);
    }
    if (!h.configured) {
        const detail = 'brain history signatures are not verified (VANT_BRAIN_TRUSTED_SIGNERS unset): git push to models/ remains a brain write';
        // (release blocker) The old remedy told EVERY install to set
        // VANT_BRAIN_HISTORY_REQUIRED=1. On a tree git does not track the gate
        // cannot verify anything, so following it turned this warn into
        // `refusing boot: not a git repository` - doctor rc 1, health FAIL and
        // `vant mcp` refusing to start. Recommend the prerequisite instead,
        // and say plainly that the gate is not available here yet.
        if (h.gitRepo === false) {
            return row('brain-history', 'high', 'warn',
                detail + ' - and this install is not a git checkout, so the strict gate cannot verify anything here',
                'make the brain a git checkout first (`vant sync`, or `git init` in the models root and commit), then set VANT_BRAIN_TRUSTED_SIGNERS=<allowed_signers> and VANT_BRAIN_HISTORY_REQUIRED=1 - see ' + DOCS_URL.brainHistory);
        }
        return row('brain-history', 'high', 'warn',
            detail,
            'set VANT_BRAIN_TRUSTED_SIGNERS=<allowed_signers> and VANT_BRAIN_HISTORY_REQUIRED=1 - see ' + DOCS_URL.brainHistory);
    }
    if (h.ok === true) {
        return row('brain-history', 'high', 'ok',
            'verified ' + (Number(h.checked) || 0) + ' commit(s) touching models/ are signed by a trusted signer',
            'none');
    }
    const count = Array.isArray(h.failures) ? h.failures.length : 0;
    const first = Array.isArray(h.failures) && h.failures[0] ? h.failures[0] : null;
    return row('brain-history', 'high', 'fail',
        count + ' commit(s) touching models/ are unsigned or signed by an untrusted signer'
        + (first ? '; first ' + String(first.sha || '').slice(0, 12) + ': ' + (first.reason || 'signature refused') : ''),
        'sign brain commits with a trusted key or update the allowed_signers file; see ' + DOCS_URL.brainHistory);
}

/** Parse one opt-in strict policy flag with the same two-sided vocabulary as the runtime. */
function _parseStrictPolicy(raw) {
    if (raw === undefined || raw === null) return { state: 'off', enabled: false };
    if (typeof raw !== 'string') return { state: 'invalid', enabled: false };
    const value = raw.trim().toLowerCase();
    if (value === '1' || value === 'true') return { state: 'on', enabled: true };
    if (value === '0' || value === 'false') return { state: 'off', enabled: false };
    return { state: 'invalid', enabled: false };
}

/** Grade the audit-head strict policy (T1203-VANT-P6HD8). */
function checkAuditHeadStrict(facts) {
    const s = facts && facts.strict;
    if (!s || typeof s !== 'object') {
        return row('audit-head-strict', 'medium', 'unknown',
            'the audit-head strict policy was not collected',
            'check VANT_AUDIT_HEAD_REQUIRE_DEDICATED; see ' + DOCS_URL.environment);
    }
    const p = _parseStrictPolicy(s.auditHead);
    if (p.state === 'invalid') {
        return row('audit-head-strict', 'medium', 'fail',
            'VANT_AUDIT_HEAD_REQUIRE_DEDICATED has an unrecognised value: strict mode fails closed with ENCRYPT_KEY_INVALID',
            'set VANT_AUDIT_HEAD_REQUIRE_DEDICATED to 1, true, 0 or false - see ' + DOCS_URL.environment);
    }
    if (p.enabled) {
        return row('audit-head-strict', 'medium', 'ok',
            'VANT_AUDIT_HEAD_REQUIRE_DEDICATED is enabled: the shared-token audit-head fallback is refused', 'none');
    }
    return row('audit-head-strict', 'medium', 'warn',
        'VANT_AUDIT_HEAD_REQUIRE_DEDICATED is not set: when VANT_AUDIT_HEAD_SECRET is absent the audit head falls back to the shared VANT_TOKEN_SECRET',
        'set VANT_AUDIT_HEAD_REQUIRE_DEDICATED=1 with a distinct VANT_AUDIT_HEAD_SECRET (`vant init` writes both on fresh installs)');
}

/** Grade the strict standalone gate policy (T1203-VANT-P6HD8, T1208-VANT-X8Q9G). */
function checkGateStrict(facts) {
    const s = facts && facts.strict;
    if (!s || typeof s !== 'object') {
        return row('gate-strict', 'medium', 'unknown',
            'the strict gate policy was not collected',
            'check VANT_GATE_STRICT; see ' + DOCS_URL.environment);
    }
    const p = _parseStrictPolicy(s.gate);
    if (p.state === 'invalid') {
        return row('gate-strict', 'medium', 'fail',
            'VANT_GATE_STRICT has an unrecognised value: the gate fails closed with GATE_STRICT_INVALID',
            'set VANT_GATE_STRICT to 1, true, 0 or false - see ' + DOCS_URL.environment);
    }
    if (s.gate === undefined || s.gate === null) {
        return row('gate-strict', 'medium', 'ok',
            'VANT_GATE_STRICT is not set: default strict denies untouched or missing standalone library sandboxes (operator bin entrypoints keep the advisory unless set to 1/true)', 'none');
    }
    if (p.enabled) {
        return row('gate-strict', 'medium', 'ok',
            'VANT_GATE_STRICT is enabled: untouched or missing standalone sandboxes are denied', 'none');
    }
    return row('gate-strict', 'medium', 'warn',
        'VANT_GATE_STRICT is disabled (0/false): untouched standalone sandboxes allow with a one-time advisory (boot still configures an explicit posture)',
        'unset VANT_GATE_STRICT (default strict) or set it to 1 to deny untouched or missing standalone sandboxes; see ' + DOCS_URL.environment);
}

/** Grade the strict memory-write policy (T1203-VANT-P6HD8). */
function checkMemoryStrict(facts) {
    const s = facts && facts.strict;
    if (!s || typeof s !== 'object') {
        return row('memory-strict', 'medium', 'unknown',
            'the strict memory-write policy was not collected',
            'check VANT_MEMORY_REQUIRE_EXPECT_REV; see ' + DOCS_URL.environment);
    }
    const p = _parseStrictPolicy(s.memory);
    if (p.state === 'invalid') {
        return row('memory-strict', 'medium', 'fail',
            'VANT_MEMORY_REQUIRE_EXPECT_REV has an unrecognised value: memory writes fail closed with MEMORY_INPUT_INVALID',
            'set VANT_MEMORY_REQUIRE_EXPECT_REV to 1, true, 0 or false - see ' + DOCS_URL.environment);
    }
    if (p.enabled) {
        return row('memory-strict', 'medium', 'ok',
            'VANT_MEMORY_REQUIRE_EXPECT_REV is enabled: unchecked learn(), state() and forget() writes are refused', 'none');
    }
    return row('memory-strict', 'medium', 'warn',
        'VANT_MEMORY_REQUIRE_EXPECT_REV is not set: unchecked memory writes keep last-wins behavior',
        'set VANT_MEMORY_REQUIRE_EXPECT_REV=1 and read the revision before every memory write');
}

/** Grade the strict model-provenance policy (T1203-VANT-P6HD8, T1208-VANT-X8Q9G). */
function checkModelGateway(facts) {
    const s = facts && facts.strict;
    if (!s || typeof s !== 'object') {
        return row('model-gateway', 'high', 'unknown',
            'the strict model-provenance policy was not collected',
            'check VANT_MODEL_GATEWAY_REQUIRED; see ' + DOCS_URL.environment);
    }
    const p = _parseStrictPolicy(s.modelGateway);
    if (p.state === 'invalid') {
        return row('model-gateway', 'high', 'fail',
            'VANT_MODEL_GATEWAY_REQUIRED has an unrecognised value: model provenance fails closed with E_MODEL_PROVENANCE_INVALID',
            'set VANT_MODEL_GATEWAY_REQUIRED to 1, true, 0 or false - see ' + DOCS_URL.environment);
    }
    if (s.modelGateway === undefined || s.modelGateway === null) {
        return row('model-gateway', 'high', 'ok',
            'VANT_MODEL_GATEWAY_REQUIRED is not set: default strict requires response-bound gateway or provider attestations', 'none');
    }
    if (p.enabled) {
        return row('model-gateway', 'high', 'ok',
            'VANT_MODEL_GATEWAY_REQUIRED is enabled: response-bound gateway or provider attestations are required', 'none');
    }
    return row('model-gateway', 'high', 'warn',
        'VANT_MODEL_GATEWAY_REQUIRED is disabled (0/false): caller/declared model provenance remains self-attested and legacy untied gateway attestations verify',
        'unset VANT_MODEL_GATEWAY_REQUIRED (default strict) or set it to 1 and pin a signing gateway or provider key - see ' + DOCS_URL.modelOutputLaw);
}

/** Grade the known-gaps page. A vanished page is a silent posture change. */
function checkKnownGaps(facts) {
    const page = facts && facts.knownGaps;
    if (!page || page.present !== true) {
        return row('known-gaps-page', 'low', 'unknown',
            'docs/security/known-gaps.md was not readable', 'check the docs/ tree is present');
    }
    if (!Number.isFinite(page.rows) || page.rows < 1) {
        return row('known-gaps-page', 'low', 'warn',
            'the known-gaps page lists ' + (page.rows || 0) + ' row(s): the gaps are not being stated',
            'restore the rows in docs/security/known-gaps.md');
    }
    return row('known-gaps-page', 'low', 'ok', page.rows + ' known gaps are stated', 'none');
}

/**
 * Grade the crew-bus signature posture (round 350, T1072-VANT-QM7RD).
 *
 * The crew-bus default posture is `required`: an envelope from a peer whose
 * key is not pinned is refused. The doctor grades the configured posture where
 * it matters: `required` is the pass, explicit `auto` is a warning because a
 * peer with no pinned key can still speak with the shared HMAC secret (with or
 * without registered peers), `legacy` checks no asymmetric signature at all,
 * and a value the module does not know is `unknown` - never a pass.
 */
function checkCrewSignatures(facts) {
    const crew = facts && facts.crew;
    if (!crew || crew.error) {
        return row('crew-signatures', 'high', 'unknown',
            'the crew-bus posture could not be read' + (crew && crew.error ? ': ' + crew.error : ''),
            'check VANT_CREW_SIGNATURES and `vant mesh status` (the registered peers); `vant doctor --json` carries the read error');
    }
    const mode = String(crew.mode || '').toLowerCase();
    const peers = Number.isFinite(crew.peers) ? crew.peers : null;
    if (mode === 'required') {
        return row('crew-signatures', 'high', 'ok',
            'required: an envelope from a peer with no pinned key is refused', 'none');
    }
    if (mode === 'legacy') {
        return row('crew-signatures', 'high', 'warn',
            'legacy: the crew bus checks no ed25519 signature at all (the documented deprecation window)',
            'remove the legacy override and pin every peer key (required is the default)');
    }
    if (mode === 'auto') {
        const peerNote = peers && peers > 0 ? ' with ' + peers + ' peer(s)' : '';
        return row('crew-signatures', 'high', 'warn',
            'auto' + peerNote + ': a peer whose key is not pinned can speak with the shared HMAC secret',
            'pin a key for every peer, or remove the VANT_CREW_SIGNATURES=auto override (required is the default)');
    }
    return row('crew-signatures', 'high', 'unknown',
        'unrecognised signature posture: ' + JSON.stringify(crew.mode == null ? null : crew.mode),
        'use auto, required or legacy (VANT_CREW_SIGNATURES)');
}

/** Run every check over a facts object. Pure: no fs, no clock, no network. */
function evaluate(facts) {
    const f = facts || {};
    return [
        checkRestBind(f),
        checkRestPlaintext(f),
        checkAuthDoor(f),
        checkSecretFilePermissions(f),
        checkOperatorGrant(f),
        checkAuditChain(f),
        checkAuditAnchor(f),
        checkSandbox(f),
        checkUncapped(f),
        checkBrainAtRest(f),
        checkCrewSignatures(f),
        checkBrainHistory(f),
        checkAuditHeadStrict(f),
        checkGateStrict(f),
        checkMemoryStrict(f),
        checkModelGateway(f),
        checkKnownGaps(f)
    ];
}

/**
 * Aggregate. Ranking and status vocabulary come from `lib/health-verdict.js`;
 * only the exit code differs (unknown -> 2), so the two surfaces cannot drift
 * on what "worse" means.
 */
function summarise(rows) {
    const list = Array.isArray(rows) ? rows : [];
    const v = healthVerdict.classify(list);
    const bySeverity = { critical: 0, high: 0, medium: 0, low: 0 };
    for (const r of list) {
        if (bySeverity[r.severity] === undefined) bySeverity[r.severity] = 0;
        if (r.status === 'fail' || r.status === 'unknown' || r.status === 'warn') bySeverity[r.severity] += 1;
    }
    return {
        schema: SCHEMA,
        status: v.status,
        exitCode: v.status === 'fail' ? 1 : (v.status === 'unknown' ? 2 : 0),
        counts: v.counts,
        fails: v.fails,
        unknowns: v.unknowns,
        warns: v.warns,
        bySeverity,
        total: list.length,
        rows: list.map((r) => ({ ...r }))
    };
}

// ------------------------------------------------------------------ collect ---

/**
 * Does this text hold a SECRET VALUE (not just a secret-named key)?
 *
 * A pure `${VAR}` / `$VAR` reference is an INTERPOLATION PLACEHOLDER, not a
 * secret - `config.example.ini` ships exactly that shape (`GITHUB_TOKEN=${GITHUB_TOKEN}`),
 * so `vant init`'s copy made every fresh install FAIL this check with exit 1.
 * A FAIL that is always there is a FAIL the operator learns to ignore, and the
 * remedy it prints ("chmod 600") would be aimed at a file with no secret in it.
 */
function _hasSecretValue(text) {
    const row = /^[A-Za-z0-9_]*(TOKEN|KEY|SECRET|PASSWORD|PASSWD)[A-Za-z0-9_]*[ \t]*=[ \t]*(\S+)/gm;
    let m;
    while ((m = row.exec(text)) !== null) {
        const value = m[2];
        if (/^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/.test(value)) continue;   // ${VAR}
        if (/^\$[A-Za-z_][A-Za-z0-9_]*$/.test(value)) continue;         // $VAR
        if (/^<[^<>]*>$/.test(value)) continue;                          // <placeholder>
        return true;
    }
    return false;
}

function _fileFacts(file) {
    try {
        const st = fs.statSync(file);
        if (!st.isFile()) return null;
        const text = fs.readFileSync(file, 'utf8');
        const hasSecret = _hasSecretValue(text);
        return { present: true, mode: st.mode & 0o777, hasSecret };
    } catch (e) {
        // ENOENT is an answer (absent); anything else is a file we could not read.
        return e && e.code === 'ENOENT' ? { present: false, mode: null, hasSecret: false } : null;
    }
}

const _AT_REST_SEAL_PREFIX = 'vant-enc:v1:';
const _AT_REST_SEALABLE = /\.(md|txt|json|ya?ml|ini|svg|cjs|js|mjs|ts)$/i;

/** Sample one fail-closed at-rest file without retaining its contents. */
function _sampleAtRestFile(full, cwd, state) {
    const rel = path.relative(cwd, full).split(path.sep).join('/');
    let prefix = '';
    try {
        const fd = fs.openSync(full, 'r');
        try {
            const buf = Buffer.alloc(_AT_REST_SEAL_PREFIX.length);
            const n = fs.readSync(fd, buf, 0, buf.length, 0);
            prefix = buf.subarray(0, n).toString('utf8');
        } finally {
            fs.closeSync(fd);
        }
    } catch (e) {
        if (e && e.code === 'ENOENT') return;
        state.sealed = false;
        if (!state.plaintext) state.plaintext = rel + ' (unreadable)';
        return;
    }
    if (prefix.startsWith(_AT_REST_SEAL_PREFIX)) {
        if (state.sealed === null) state.sealed = true;
        if (!state.sampled) state.sampled = rel;
    } else {
        state.sealed = false;
        if (!state.plaintext) state.plaintext = rel;
    }
}

/** Walk a brain/snapshot tree for sealable text files under encryption-on. */
function _sampleAtRestTree(dir, cwd, state) {
    let entries;
    try {
        entries = primitives.readdirSync(dir, { withFileTypes: true });
    } catch (e) {
        if (e && e.code === 'ENOENT') return;
        state.sealed = false;
        if (!state.plaintext) state.plaintext = path.relative(cwd, dir).split(path.sep).join('/') + ' (unreadable)';
        return;
    }
    for (const ent of entries) {
        if (state.sealed === false) return;
        const full = path.join(dir, ent.name);
        if (ent.isSymbolicLink()) continue;
        if (ent.isDirectory()) {
            if (ent.name === '.wal') continue;
            _sampleAtRestTree(full, cwd, state);
            continue;
        }
        // The layout marker is structural metadata, not brain content: the
        // storage layout guard and migrations read it as plaintext before any
        // storage key is needed. Sampling it made every fresh encrypted
        // install fail doctor with "still plaintext"; corrupt backups of the
        // marker are plaintext for the same reason.
        if (ent.name === '.layout-version.json'
            || ent.name.startsWith('.layout-version.json.corrupt-')) continue;
        if (!ent.isFile() || !_AT_REST_SEALABLE.test(ent.name)) continue;
        _sampleAtRestFile(full, cwd, state);
    }
}

/** Sample the audit-rotate archives and prune receipt when present. */
function _sampleAtRestAudit(modelsRoot, cwd, state) {
    const auditDir = path.join(modelsRoot, 'audit-rotate');
    let entries;
    try {
        entries = primitives.readdirSync(auditDir, { withFileTypes: true });
    } catch (e) {
        if (e && e.code === 'ENOENT') return;
        state.sealed = false;
        if (!state.plaintext) state.plaintext = path.relative(cwd, auditDir).split(path.sep).join('/') + ' (unreadable)';
        return;
    }
    for (const ent of entries) {
        if (state.sealed === false) return;
        if (!ent.isFile() || !/^(?:audit-\d+\.json|\.audit-pruned\.json)$/.test(ent.name)) continue;
        _sampleAtRestFile(path.join(auditDir, ent.name), cwd, state);
    }
}

/**
 * Read the real install. Every fact is collected in its own try/catch: a module
 * that throws leaves `undefined`, and the check that needed it answers
 * `unknown` instead of a green light.
 */
function collect(options = {}) {
    const cwd = options.cwd || process.cwd();
    const config = require('./config');
    const facts = {};

    try { facts.bind = config.serverBind(); } catch (e) { /* unknown */ }
    try { facts.cert = config.serverCert(); } catch (e) { /* unknown */ }
    try { facts.plaintextOptIn = config.serverInsecure() === true; } catch (e) { /* unknown */ }
    try { facts.auth = config.authPosture(); } catch (e) { /* unknown */ }

    try {
        facts.files = {
            '.env': _fileFacts(path.join(cwd, '.env')),
            'config.ini': _fileFacts(path.join(cwd, 'config.ini'))
        };
    } catch (e) { /* unknown */ }

    try {
        const brainConfig = config.loadBrainConfig(config.currentBrainName && config.currentBrainName()) || {};
        const org = brainConfig.orgchart || {};
        if (Array.isArray(org.operatorScopes)) facts.operatorScopes = org.operatorScopes.slice();
        else facts.operatorScopes = [];
        // A persisted operator grant IS a declared posture (boot hydrates it
        // widen-only). The sandbox-posture row reads it so it can tell "the
        // ledger widened an unconfigured sandbox" from "the operator declared
        // this on purpose".
        const caps = org.operatorCapabilities;
        facts.operatorCaps = caps && typeof caps === 'object' && !Array.isArray(caps)
            ? Object.keys(caps).filter((k) => caps[k] === true) : [];
    } catch (e) { /* unknown */ }

    try { facts.audit = require('./audit').verify(); } catch (e) { facts.audit = { error: e && e.message }; }
    try {
        const audit = require('./audit');
        facts.anchor = typeof audit.readHead === 'function' ? audit.readHead() : undefined;
    } catch (e) { /* unknown */ }

    try {
        // (round 350, T1072) The posture the known-gaps page states in prose.
        const bus = require('./crew-bus');
        const st = typeof bus.status === 'function' ? bus.status() : {};
        const declared = (st && st.signatures) || process.env.VANT_CREW_SIGNATURES || 'required';
        let peers = null;
        try {
            const reg = require('./node-registry');
            const list = typeof reg.listNodes === 'function' ? reg.listNodes() : reg.list();
            if (Array.isArray(list)) peers = list.length;
        } catch (e) { peers = null; }
        facts.crew = { mode: declared, peers, listening: !!(st && st.listening) };
    } catch (e) { facts.crew = { error: String((e && e.message) || e).slice(0, 160) }; }

    try { facts.sandbox = require('./sandbox').capabilityPosture(); } catch (e) { /* unknown */ }
    try {
        const shared = require('./storage/shared');
        const mode = shared.storageEncryptMode();
        const enabled = mode.enabled;
        const keyRaw = process.env.VANT_STORAGE_KEY;
        const keyPresent = typeof keyRaw === 'string' && keyRaw.trim().length > 0;
        const state = { sealed: null, sampled: null, plaintext: null };
        if (enabled) {
            const cwdModels = path.resolve(cwd, 'models');
            let modelsRoot = cwdModels;
            if (!primitives.isDirectoryPath(cwdModels)) {
                try {
                    const bp = path.resolve(require('./brain').getBrainPath());
                    const match = bp.match(/^(.*)[\\/](?:private|public)[\\/][^\\/]+$/);
                    if (match && primitives.isDirectoryPath(match[1])) modelsRoot = match[1];
                } catch (e) {
                    modelsRoot = cwdModels;
                }
            }
            if (primitives.isDirectoryPath(modelsRoot)) {
                _sampleAtRestTree(path.join(modelsRoot, 'private'), cwd, state);
                _sampleAtRestTree(path.join(modelsRoot, 'public'), cwd, state);
                _sampleAtRestFile(path.join(modelsRoot, 'state.json'), cwd, state);
                _sampleAtRestAudit(modelsRoot, cwd, state);
                _sampleAtRestTree(path.join(modelsRoot, '.snapshots'), cwd, state);
            }
        }
        facts.brainEncryption = { enabled, required: mode.required, keyPresent, sealed: state.sealed, sampled: state.sampled };
        if (mode.invalid) facts.brainEncryption.invalid = true;
        if (state.plaintext) facts.brainEncryption.plaintext = state.plaintext;
    } catch (e) { /* unknown */ }
    try { facts.uncapped = require('./limits').UNCAPPED; } catch (e) { /* unknown */ }
    try {
        const bh = require('./brain-history');
        facts.brainHistory = bh.verifyBrainHistory({ repo: options.repo || cwd });
        // The remedy depends on the install's SHAPE: on a tree git does not
        // track, enabling the strict gate refuses boot (`not a git repository`)
        // instead of verifying anything. Probe first, recommend honestly.
        if (typeof bh.isGitRepo === 'function') {
            const probe = bh.isGitRepo(options.repo || cwd);
            facts.brainHistory.gitRepo = probe.gitRepo === true;
            if (!probe.gitRepo && probe.reason) facts.brainHistory.gitRepoError = probe.reason;
        }
    } catch (e) {
        facts.brainHistory = { error: String((e && e.message) || e).slice(0, 240) };
    }
    try {
        // (T1203-VANT-P6HD8) Raw opt-in policy values; parsing stays in evaluate().
        facts.strict = {
            auditHead: process.env.VANT_AUDIT_HEAD_REQUIRE_DEDICATED,
            gate: process.env.VANT_GATE_STRICT,
            memory: process.env.VANT_MEMORY_REQUIRE_EXPECT_REV,
            modelGateway: process.env.VANT_MODEL_GATEWAY_REQUIRED
        };
    } catch (e) { /* unknown */ }
    // The page describes THIS code, so it is resolved from the PACKAGE root
    // first - an npm-installed `vant-os` carries it at
    // `node_modules/vant-os/docs/...`, not under the operator's cwd. Falling
    // back to the cwd keeps a checkout and a copied tree working. Without the
    // package root, every installed pod answered `unknown` here and `vant
    // doctor` exited 2 on a healthy install.
    const pageRoots = [path.resolve(__dirname, '..'), cwd];
    let page = null;
    for (const root of pageRoots) {
        try {
            page = primitives.readFileSync(path.join(root, 'docs', 'security', 'known-gaps.md'), 'utf8');
            break;
        } catch (e) { /* try the next root */ }
    }
    facts.knownGaps = page === null
        ? { present: false, rows: 0 }
        : { present: true, rows: markdownRows(page) };

    return facts;
}

/** Collect, evaluate, aggregate: what the CLI calls. */
function run(options = {}) {
    return summarise(evaluate(collect(options)));
}

module.exports = {
    SCHEMA,
    CHECKS,
    SEVERITIES,
    row,
    isLoopback,
    markdownRows,
    evaluate,
    summarise,
    collect,
    run,
    fileFacts: _fileFacts
};
