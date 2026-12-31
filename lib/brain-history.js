'use strict';

/**
 * Signed brain history (T1198-VANT-1FZZ5).
 *
 * THE GAP: repository permissions are brain permissions. A push to the repo
 * can rewrite `models/` without passing the runtime's sandbox or audit gates.
 * This module adds a second write gate at load time: commits touching `models/`
 * must carry a git signature from a signer pinned in an SSH `allowed_signers`
 * file. It does not prevent a push; it refuses to boot a runtime over history
 * that does not prove a pinned signer wrote the memory.
 *
 * CONFIGURATION (all opt-in; an install that sets nothing keeps today's
 * behaviour):
 *
 *   VANT_BRAIN_HISTORY_REQUIRED=1|true   strict: boot refuses unsigned or
 *                                        untrusted brain history before state
 *                                        moves. 0|false|unset is off. Any other
 *                                        value fails closed.
 *   VANT_BRAIN_TRUSTED_SIGNERS=<file>    path to a regular, non-symlink SSH
 *                                        allowed_signers file (public data,
 *                                        no secrets).
 *   VANT_BRAIN_HISTORY_BASE=<ref>        optional git revision; when set only
 *                                        `base..HEAD` is verified. Without it
 *                                        every commit reachable from HEAD that
 *                                        touches `models/` is verified.
 *
 * FAIL-CLOSED DETAILS: refs starting with `-` or holding whitespace/control
 * characters are refused; a history with more than MAX_COMMITS commits
 * touching `models/` fails closed instead of silently skipping the tail; git
 * runs with explicit argv (no shell), a timeout, a bounded output buffer, and
 * overrides for the signature format, program and allowed-signers file so a
 * repo-local git config cannot redirect verification. Merge commits are
 * verified like any other commit touching the path.
 *
 * While the feature is off, calls return quickly and never run git. When
 * `VANT_BRAIN_TRUSTED_SIGNERS` is unset the report says `configured: false`
 * honestly; the doctor surfaces that as a warning.
 */

const path = require('path');
const primitives = require('./primitives');
const { spawnSync } = require('child_process');

const REQUIRED_ENV = 'VANT_BRAIN_HISTORY_REQUIRED';
const SIGNERS_ENV = 'VANT_BRAIN_TRUSTED_SIGNERS';
const BASE_ENV = 'VANT_BRAIN_HISTORY_BASE';

const GIT_TIMEOUT_MS = 10000;
const GIT_MAX_BUFFER = 4 * 1024 * 1024;
const MAX_COMMITS = 500;
const DEFAULT_MODELS_PATH = 'models';
const SHA_RE = /^[0-9a-f]{40,64}$/;
const DOCS_URL = 'https://docs.creadev.org/vant/security/brain-history';
// A single revision name: no leading -, no whitespace/control, no range dots,
// no rev-parse magic that can read an arbitrary path or reflog expression.
const BASE_RE = /^[A-Za-z0-9][A-Za-z0-9._/~-]{0,200}$/;

function _refuse(message, details) {
    const errors = require('./error');
    return new errors.VantError('brain history: ' + message, {
        code: errors.CODES.CONFIG_INVALID,
        retryable: false,
        details: details || {}
    });
}

function _firstLine(text) {
    const lines = String(text || '').split(/\r?\n/);
    for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed) return trimmed.slice(0, 240);
    }
    return '';
}

function _validBase(value) {
    return typeof value === 'string' && BASE_RE.test(value) && !value.includes('..');
}

/**
 * Parse the three environment variables into a plain policy object. `opts`
 * (signers, base, required) overrides the environment for library callers and
 * tests. Returns `{ required, requiredError, signersPath, base, errors }`.
 */
function parsePolicy(env, opts = {}) {
    const e = env || {};
    const errors = [];
    let required = false;
    let requiredError = null;
    if (opts.required === true) {
        required = true;
    } else if (opts.required === false) {
        required = false;
    } else if (Object.prototype.hasOwnProperty.call(e, REQUIRED_ENV) && e[REQUIRED_ENV] !== undefined) {
        const raw = e[REQUIRED_ENV];
        const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
        if (value === '1' || value === 'true') required = true;
        else if (value === '0' || value === 'false') required = false;
        else {
            requiredError = REQUIRED_ENV + ' must be 1, true, 0 or false';
            errors.push(requiredError);
        }
    }

    let signersPath = null;
    if (opts.signers !== undefined) {
        if (opts.signers === null || opts.signers === '') {
            signersPath = null;
        } else if (typeof opts.signers !== 'string' || !opts.signers.trim()) {
            errors.push(SIGNERS_ENV + ' must be a non-empty path');
        } else {
            signersPath = opts.signers.trim();
        }
    } else if (Object.prototype.hasOwnProperty.call(e, SIGNERS_ENV) && e[SIGNERS_ENV] !== undefined) {
        const raw = e[SIGNERS_ENV];
        if (typeof raw !== 'string' || !raw.trim()) {
            errors.push(SIGNERS_ENV + ' is set but empty');
        } else {
            signersPath = raw.trim();
        }
    }

    let base = null;
    if (opts.base !== undefined) {
        if (opts.base === null || opts.base === '') {
            base = null;
        } else if (!_validBase(opts.base)) {
            errors.push(BASE_ENV + ' is not a valid git revision (single ref, no leading -, no range)');
        } else {
            base = opts.base;
        }
    } else if (Object.prototype.hasOwnProperty.call(e, BASE_ENV) && e[BASE_ENV] !== undefined) {
        const raw = e[BASE_ENV];
        if (typeof raw !== 'string' || !raw.trim()) {
            errors.push(BASE_ENV + ' is set but empty');
        } else if (!_validBase(raw.trim())) {
            errors.push(BASE_ENV + ' is not a valid git revision (single ref, no leading -, no range)');
        } else {
            base = raw.trim();
        }
    }

    return { required, requiredError, signersPath, base, errors };
}

/** Read the three variables literally so the env-inventory gate sees them. */
function policyFromEnv(opts = {}) {
    return parsePolicy({
        VANT_BRAIN_HISTORY_REQUIRED: process.env.VANT_BRAIN_HISTORY_REQUIRED,
        VANT_BRAIN_TRUSTED_SIGNERS: process.env.VANT_BRAIN_TRUSTED_SIGNERS,
        VANT_BRAIN_HISTORY_BASE: process.env.VANT_BRAIN_HISTORY_BASE
    }, opts);
}

function _gitEnv() {
    const env = Object.assign({}, process.env, {
        GIT_TERMINAL_PROMPT: '0',
        GIT_OPTIONAL_LOCKS: '0',
        GIT_PAGER: 'cat',
        LC_ALL: 'C'
    });
    // A parent git process (hook, test harness) can pin GIT_DIR / work tree to
    // another repository; the explicit repo path must be the one measured.
    delete env.GIT_DIR;
    delete env.GIT_WORK_TREE;
    delete env.GIT_INDEX_FILE;
    delete env.GIT_COMMON_DIR;
    delete env.GIT_OBJECT_DIRECTORY;
    delete env.GIT_ALTERNATE_OBJECT_DIRECTORIES;
    return env;
}

function _spawnGit(args, cwd) {
    const res = spawnSync('git', args, {
        cwd,
        encoding: 'utf8',
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: GIT_MAX_BUFFER,
        env: _gitEnv(),
        stdio: ['ignore', 'pipe', 'pipe']
    });
    return {
        status: res.status,
        signal: res.signal || null,
        stdout: res.stdout || '',
        stderr: res.stderr || '',
        spawnError: res.error || null
    };
}

function _baseReport(extra) {
    return Object.assign({
        ok: false,
        verified: false,
        configured: false,
        required: false,
        repo: null,
        base: null,
        models: DEFAULT_MODELS_PATH,
        checked: 0,
        signed: [],
        failures: [],
        error: null
    }, extra);
}

function _resolveModelsPath(value) {
    if (value === undefined || value === null) return DEFAULT_MODELS_PATH;
    if (typeof value !== 'string' || !value.trim()) return null;
    const cleaned = value.trim().replace(/\\/g, '/').replace(/\/+$/, '');
    if (!cleaned || cleaned.startsWith('/') || cleaned.startsWith('-')) return null;
    const parts = cleaned.split('/');
    if (parts.some((p) => !p || p === '.' || p === '..' || p === '.git')) return null;
    return parts.join('/');
}

/**
 * Verify that commits touching `models/` are signed by a signer listed in the
 * SSH allowed_signers file. Returns a structured report; never throws for a
 * verification failure (callers decide whether to refuse).
 *
 * @param {object} opts - { repo, signers, base, required, modelsPath, env }
 */
function verifyBrainHistory(opts = {}) {
    const env = opts.env || process.env;
    const policy = opts.env || opts.signers !== undefined || opts.base !== undefined || opts.required !== undefined
        ? parsePolicy(env, opts)
        : policyFromEnv(opts);
    const modelsPath = _resolveModelsPath(opts.modelsPath);
    const baseReport = _baseReport({
        required: policy.required,
        configured: !!policy.signersPath,
        base: policy.base,
        models: modelsPath || DEFAULT_MODELS_PATH
    });
    baseReport.repo = opts.repo ? path.resolve(String(opts.repo)) : path.resolve(process.cwd());

    if (policy.errors.length) {
        baseReport.error = policy.errors.join('; ');
        return baseReport;
    }
    if (modelsPath === null) {
        baseReport.error = 'modelsPath must be a relative path inside the repository without .. or .git';
        return baseReport;
    }
    if (!policy.signersPath) {
        if (policy.required) baseReport.error = REQUIRED_ENV + ' requires ' + SIGNERS_ENV;
        return baseReport;
    }

    const signersAbs = path.resolve(baseReport.repo, policy.signersPath);
    let signersStat;
    try {
        signersStat = primitives.lstatSync(signersAbs);
    } catch (e) {
        baseReport.error = SIGNERS_ENV + ' is not readable: ' + ((e && (e.code || e.message)) || 'error');
        return baseReport;
    }
    if (signersStat.isSymbolicLink() || !signersStat.isFile()) {
        baseReport.error = SIGNERS_ENV + ' must be a regular non-symlink file';
        return baseReport;
    }

    // Resolve the repository top level so the pathspec and git commands always
    // address the same tree, even when the caller passed a subdirectory.
    const top = _spawnGit(['-C', baseReport.repo, 'rev-parse', '--show-toplevel'], baseReport.repo);
    if (top.spawnError) {
        baseReport.error = 'git could not be started: ' + (top.spawnError.code || top.spawnError.message || 'error');
        return baseReport;
    }
    if (top.status !== 0) {
        baseReport.error = 'not a git repository: ' + (_firstLine(top.stderr) || 'rev-parse failed');
        return baseReport;
    }
    const repoRoot = path.resolve(top.stdout.trim());
    baseReport.repo = repoRoot;

    const revRange = policy.base ? policy.base + '..HEAD' : 'HEAD';
    const listed = _spawnGit(
        ['-C', repoRoot, 'log', '--format=%H%x1f%s', revRange, '--', modelsPath],
        repoRoot
    );
    if (listed.spawnError) {
        baseReport.error = 'git log could not complete: ' + (listed.spawnError.code || listed.spawnError.message || 'error');
        return baseReport;
    }
    if (listed.status !== 0) {
        baseReport.error = 'git log failed for ' + revRange + ': ' + (_firstLine(listed.stderr) || 'exit ' + listed.status);
        return baseReport;
    }
    const commits = [];
    for (const line of listed.stdout.split('\n')) {
        if (!line.trim()) continue;
        const sep = line.indexOf('\x1f');
        const sha = (sep >= 0 ? line.slice(0, sep) : line).trim();
        const subject = (sep >= 0 ? line.slice(sep + 1) : '').slice(0, 200);
        if (!SHA_RE.test(sha)) {
            baseReport.error = 'git log returned a malformed commit id';
            return baseReport;
        }
        commits.push({ sha, subject });
    }
    if (commits.length > MAX_COMMITS) {
        baseReport.error = 'history touches ' + commits.length + ' commit(s), above the verified cap of '
            + MAX_COMMITS + '; narrow the range with ' + BASE_ENV;
        return baseReport;
    }

    for (const commit of commits) {
        const verify = _spawnGit([
            '-C', repoRoot,
            '-c', 'gpg.format=ssh',
            '-c', 'gpg.ssh.program=ssh-keygen',
            '-c', 'gpg.ssh.allowedSignersFile=' + signersAbs,
            'verify-commit', commit.sha
        ], repoRoot);
        if (verify.spawnError) {
            baseReport.failures.push({
                sha: commit.sha,
                subject: commit.subject,
                reason: 'git verify-commit could not complete: ' + (verify.spawnError.code || verify.spawnError.message || 'error')
            });
            continue;
        }
        if (verify.status !== 0) {
            const line = _firstLine(verify.stderr);
            baseReport.failures.push({
                sha: commit.sha,
                subject: commit.subject,
                reason: 'unsigned or untrusted signature' + (line ? ': ' + line : '')
            });
            continue;
        }
        const match = /Good "git" signature for ([^\r\n]+)/.exec(verify.stderr || '');
        baseReport.signed.push({
            sha: commit.sha,
            subject: commit.subject,
            signer: match ? match[1].trim().slice(0, 200) : 'trusted signer'
        });
    }

    baseReport.checked = commits.length;
    baseReport.ok = baseReport.failures.length === 0;
    baseReport.verified = true;
    return baseReport;
}

/**
 * Strict boot gate. When VANT_BRAIN_HISTORY_REQUIRED is off this returns
 * immediately without touching git. When on, an unset or malformed policy, a
 * missing signers file, or any unsigned/untrusted commit touching `models/`
 * throws a typed CONFIG_INVALID refusal before boot writes state.
 */
/**
 * Is this directory inside a git checkout?
 *
 * The doctor row needs the answer BEFORE it prints a remedy: on an install
 * whose models/ is not a git repository, telling the operator to set
 * VANT_BRAIN_HISTORY_REQUIRED=1 turns a warn into `refusing boot: not a git
 * repository` - the gate cannot verify history that git does not track. This
 * reuses the same bounded git spawn verifyBrainHistory uses.
 *
 * @param {string} [repo] - directory to probe (defaults to cwd)
 * @returns {{gitRepo: boolean, reason?: string}}  (a diagnostic probe: `reason`, never a refusal `error`)
 */
function isGitRepo(repo) {
    const cwd = repo ? path.resolve(String(repo)) : path.resolve(process.cwd());
    const top = _spawnGit(['-C', cwd, 'rev-parse', '--show-toplevel'], cwd);
    if (top.spawnError) return { gitRepo: false, reason: 'git could not be started: ' + (top.spawnError.code || top.spawnError.message || 'error') };
    if (top.status !== 0) return { gitRepo: false, reason: _firstLine(top.stderr) || 'rev-parse failed' };
    return { gitRepo: true };
}

function assertBrainHistoryRequired(opts = {}) {
    const policy = opts.env || opts.signers !== undefined || opts.base !== undefined || opts.required !== undefined
        ? parsePolicy(opts.env || process.env, opts)
        : policyFromEnv(opts);
    if (policy.requiredError) throw _refuse(policy.requiredError, { env: REQUIRED_ENV });
    if (!policy.required) return { required: false, skipped: true, ok: true };
    if (policy.errors.length) throw _refuse(policy.errors.join('; '));
    const report = verifyBrainHistory(opts);
    if (!report.ok) {
        let reason = report.error || '';
        if (!reason && report.failures.length) {
            const first = report.failures[0];
            reason = report.failures.length + ' commit(s) touching ' + report.models
                + ' are not signed by a trusted signer; first ' + first.sha.slice(0, 12)
                + ' (' + first.subject + '): ' + first.reason;
        }
        if (!reason) reason = 'brain history could not be verified';
        throw _refuse('refusing boot: ' + reason
            + ' — make the brain a git checkout it can verify (see ' + DOCS_URL + '), or unset ' + REQUIRED_ENV,
            { env: REQUIRED_ENV, failures: report.failures.length });
    }
    return report;
}

module.exports = {
    REQUIRED_ENV,
    SIGNERS_ENV,
    BASE_ENV,
    MAX_COMMITS,
    parsePolicy,
    policyFromEnv,
    verifyBrainHistory,
    verifyHistory: verifyBrainHistory,
    isGitRepo,
    assertBrainHistoryRequired
};
