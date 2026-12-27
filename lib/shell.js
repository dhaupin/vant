/**
 * Shell - Command execution with full security chain (v0.8.6)
 * WITH EVENT EMISSIONS - command execution emits globally
 *
 * SECURITY: Heavy protection layer
 * - VAF: Input validation + command injection prevention
 * - Sandbox: Capability gating (canExec)
 * - QoS: Rate limiting
 * - Escrow: Budget limiting
 * - Lock: Concurrent serialization
 * - Audit: All operations logged
 * - Limits: Timeout, allowed commands whitelist
 *
 * Uses: vaf.js, sandbox.js, qos.js, escrow.js, brain-lock.js, audit.js, sudo.js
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

const { spawn: cpSpawn } = require('child_process');
const _path = require('path');
const vaf = require('./vaf');
const primitives = require('./primitives');
const sudo = require('./sudo');
const audit = require('./audit');
const errors = require('./error');

// Current task context (settable for agent delegation)
let _currentTaskId = 'default';

// Get current task ID (context priority: explicit → runtime → agent → default)
function _getTaskId() {
    return _currentTaskId || 'default';
}

// Set current task ID (for agent delegation)
function setTaskId(taskId) {
    _currentTaskId = taskId;
    return { taskId: _currentTaskId };
}

// Get current task ID info
function getTaskId() {
    return _currentTaskId;
}

// Security: Sandbox
function _getSandbox() {
    let sb = global._sandbox;
    if (!sb) try { sb = global._sandbox = require('./sandbox'); } catch (e) {}
    return sb;
}

// Security: QoS
function _getQoS() {
    let qos = global._qos;
    if (!qos) try { qos = global._qos = require('./qos'); } catch (e) {}
    return qos;
}

// Security: Escrow
function _getEscrow() {
    let esc = global._escrow;
    if (!esc) try { esc = global._escrow = require('./escrow'); } catch (e) {}
    return esc;
}

// Debit one accepted shell operation after locks are held and before the child
// starts. Missing recordSpend on a thin mock is left alone for compatibility;
// the real escrow module exposes it and a refused debit fails closed.
function _chargeEscrow(esc, amount = 1) {
    if (!esc || typeof esc.recordSpend !== 'function') return null;
    let spend;
    try {
        spend = esc.recordSpend('exec', amount);
    } catch (e) {
        spend = { recorded: false, reason: (e && e.message) || 'spend failed', code: e && e.code };
    }
    if (!spend || spend.recorded !== true) {
        const why = (spend && (spend.reason || spend.error)) || 'budget spend refused';
        throw new errors.VantError('EBUDGET: ' + why, { code: errors.CODES.SANDBOX_BUDGET_EXCEEDED, retryable: true });
    }
    return spend;
}

// Security: Lock
// (pass 107, F6) Direct lazy require — no `global._lock`. That global was a
// shared side-channel only some callers set, so a bare consumer silently ran
// unlocked. Lazy + cached locally; the lock module is a plain require.
let _lockMod = null;
function _getLock() {
    if (!_lockMod || typeof _lockMod.acquireBrainLock !== 'function') {
        try {
            const candidate = require('./brain-lock');
            if (candidate && typeof candidate.acquireBrainLock === 'function') _lockMod = candidate;
        } catch (e) { /* lock unavailable — caller degrades */ }
    }
    return _lockMod;
}

// LIMITS - Prevent disasters
const DEFAULT_TIMEOUT = 30000;  // 30s default
const MAX_TIMEOUT = 120000;     // 2min max
const MAX_OUTPUT = 1024 * 1024; // 1MB output max

// DEFAULT ALLOWED COMMANDS - Base whitelist
const DEFAULT_ALLOWED_COMMANDS = new Set([
    'git', 'node', 'npm', 'npx', 'pnpm', 'yarn',
    'python', 'python3', 'pip',
    'cat', 'ls', 'pwd', 'echo', 'head', 'tail', 'grep', 'find', 'wc',
    'mkdir', 'rm', 'rmdir', 'cp', 'mv', 'touch', 'chmod', 'chown',
    'curl', 'wget',
    'docker', 'kubectl', 'helm',
    'vant', 'deno', 'bun'
]);

// Dynamic whitelist - can be updated at runtime
let _allowedCommands = null;

// Get allowed commands (config override or default)
function _getAllowedCommands() {
    if (_allowedCommands) return _allowedCommands;

    // Try config first
    let config = null;
    try { config = require('./config'); } catch (e) {}

    if (config && config.get) {
        const custom = config.get('shell.allowed');
        if (custom && Array.isArray(custom)) {
            _allowedCommands = new Set(custom);
            return _allowedCommands;
        }
    }

    _allowedCommands = new Set(DEFAULT_ALLOWED_COMMANDS);
    return _allowedCommands;
}

// Set allowed commands at runtime
function setAllowedCommands(commands) {
    _allowedCommands = new Set(commands);
    return { allowed: Array.from(_allowedCommands) };
}

// Get default commands
function getDefaultCommands() {
    return Array.from(DEFAULT_ALLOWED_COMMANDS);
}

// Get current commands
function getAllowedCommands() {
    return Array.from(_getAllowedCommands());
}

// SECURITY HELPERS
function _validateCommand(cmd) {
    if (!cmd || typeof cmd !== 'string') throw new errors.VantError('Invalid command', { code: errors.CODES.SHELL_EXEC_DENIED, retryable: false });

    // Get first word (command)
    const parts = cmd.trim().split(/\s+/);
    const command = parts[0];

    // VAF sanitize
    // (round-4b, R4-12) Trim before returning. The whitelist check already
    // trims to find the command, but the RETURNED string kept the leading
    // whitespace, so `exec('  git status')` passed validation and then
    // `spawn('', ...)` threw a raw ERR_INVALID_ARG_VALUE out of the caller.
    // A command the validator accepts must be runnable.
    const safe = vaf.sanitize(cmd).trim();

    // SECURITY: Whitelist mode - only allow whitelisted commands OR explicitly safe ones
    if (!_getAllowedCommands().has(command)) {
        // Block all non-whitelisted commands by default (stricter security)
        throw new errors.VantError('EDENIED: command not in whitelist', { code: errors.CODES.SHELL_EXEC_DENIED, retryable: false });
    }

    return safe;
}

function _checkTimeout(timeout) {
    const t = timeout ?? DEFAULT_TIMEOUT;
    if (t > MAX_TIMEOUT) throw new errors.VantError('ETIMEOUT: max timeout exceeded', { code: errors.CODES.SHELL_EXEC_DENIED, retryable: false });
    return t;
}

function _audit(op, data) {
    try { audit?.log?.({ component: 'shell', op, data, time: Date.now() }); } catch (e) { /* audit is best-effort: a failed ledger write must not fail the command */ }
}

// Environment variables that turn a benign command into arbitrary code load or
// alter the loader/shell startup. A caller may pass options.env to spawn(),
// but not one of these (only the process's own inherited env can carry them).
const BLOCKED_SPAWN_ENV = /^(?:LD_PRELOAD|LD_LIBRARY_PATH|DYLD_[A-Z0-9_]+|NODE_OPTIONS|NODE_PATH|PYTHONPATH|PYTHONSTARTUP|PERL5OPT|PERL5LIB|RUBYOPT|BASH_ENV|ENV|SHELLOPTS|BASHOPTS|IFS)$/i;

function _validateSpawnOptions(options) {
    if (options === null || typeof options !== 'object' || Array.isArray(options)) {
        throw new errors.VantError('Invalid spawn options', { code: errors.CODES.SHELL_EXEC_DENIED, retryable: false });
    }
    let cwd = process.cwd();
    if (options.cwd !== undefined && options.cwd !== null) {
        if (typeof options.cwd !== 'string' || options.cwd.trim() === '') {
            throw new errors.VantError('Invalid spawn cwd', { code: errors.CODES.SHELL_EXEC_DENIED, retryable: false });
        }
        const resolved = _path.resolve(cwd, options.cwd);
        if (!primitives.isDirectoryPath(resolved)) {
            throw new errors.VantError('Invalid spawn cwd: not a directory', { code: errors.CODES.SHELL_EXEC_DENIED, retryable: false });
        }
        cwd = resolved;
    }
    const extraEnv = {};
    if (options.env !== undefined && options.env !== null) {
        if (typeof options.env !== 'object' || Array.isArray(options.env)) {
            throw new errors.VantError('Invalid spawn env', { code: errors.CODES.SHELL_EXEC_DENIED, retryable: false });
        }
        const proto = Object.getPrototypeOf(options.env);
        if (proto !== Object.prototype && proto !== null) {
            throw new errors.VantError('Invalid spawn env', { code: errors.CODES.SHELL_EXEC_DENIED, retryable: false });
        }
        for (const key of Object.keys(options.env)) {
            if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)
                || key === '__proto__' || key === 'constructor' || key === 'prototype'
                || BLOCKED_SPAWN_ENV.test(key)) {
                throw new errors.VantError('Refused spawn env key: ' + key, { code: errors.CODES.SHELL_EXEC_DENIED, retryable: false });
            }
            const value = options.env[key];
            if (!['string', 'number', 'boolean'].includes(typeof value)) {
                throw new errors.VantError('Invalid spawn env value for ' + key, { code: errors.CODES.SHELL_EXEC_DENIED, retryable: false });
            }
            extraEnv[key] = String(value);
        }
    }
    return { cwd, env: extraEnv };
}

/**
 * Execute shell command with full security chain
 */
async function exec(cmd, options = {}) {
    const sb = _getSandbox();
    const qos = _getQoS();
    const esc = _getEscrow();
    const lock = _getLock();

    // 1. Sudo: canExec?
    if (!sudo.can(_getTaskId() || 'default', 'exec')) {
        throw new errors.VantError('EPERM: exec not allowed by sudo', { code: errors.CODES.SUDO_DENIED, retryable: false });
    }

    // 2. Sandbox: canExec (additional check)
    if (sb && typeof sb.can === 'function' && !sb.can('canExec')) {
        throw new errors.VantError('EPERM: canExec not allowed by sandbox', { code: errors.CODES.SANDBOX_EXEC_DENIED, retryable: false });
    }

    // 2. QoS: rate limit
    const q = qos?.canProceed?.('exec');
    if (q === false) {
        throw new errors.VantError('E429: rate limited', { code: errors.CODES.RATE_LIMIT_EXCEEDED, retryable: true });
    }

    // 2b. Validate the command and timeout BEFORE reserving budget or taking
    // the lock: a refused command must not leak either resource.
    const safeCmd = _validateCommand(cmd);
    const timeout = _checkTimeout(options.timeout);
    _audit('exec', { cmd: safeCmd });

    let holdId = null;
    let release = null;
    try {
        // 3. Escrow: budget availability + a real reservation. The old
        // `esc.reserve('exec', 1)` tested a method Escrow has never had
        // (canSpend/hold/release are the real API), so the budget was dead and
        // release('exec', 1) ran against a hold that never existed. canSpend()
        // answers a verdict object - never truthy-test one. hold() reserves
        // while the command runs; release(holdId) frees only this call's id.
        if (esc) {
            if (typeof esc.canSpend !== 'function') {
                throw new errors.VantError('EBUDGET: escrow layer unavailable', { code: errors.CODES.SANDBOX_BUDGET_EXCEEDED, retryable: true });
            }
            let verdict;
            try {
                verdict = esc.canSpend('exec', 1);
            } catch (e) {
                verdict = { allowed: false, reason: (e && e.message) || 'budget check failed' };
            }
            const allowed = verdict && typeof verdict === 'object' ? verdict.allowed === true : verdict === true;
            if (!allowed) {
                throw new errors.VantError('EBUDGET: insufficient budget', { code: errors.CODES.SANDBOX_BUDGET_EXCEEDED, retryable: true });
            }
            if (typeof esc.hold === 'function') {
                const candidate = 'shell:exec:' + process.pid + ':' + Date.now().toString(36) + ':' + Math.random().toString(36).slice(2, 8);
                let held;
                try {
                    held = esc.hold(candidate, { amount: 1, agent: 'exec' });
                } catch (e) {
                    held = { held: false, reason: (e && e.message) || 'hold failed' };
                }
                const okHold = held && typeof held === 'object' ? held.held === true : held === true;
                if (!okHold) {
                    throw new errors.VantError('EBUDGET: insufficient budget', { code: errors.CODES.SANDBOX_BUDGET_EXCEEDED, retryable: true });
                }
                holdId = (held && typeof held === 'object' && typeof held.holdId === 'string' && held.holdId) ? held.holdId : candidate;
            }
        }

        // 4. Lock: serialize
        // Pass-19 lock API fix: acquire() resolves to a token string; call
        // release(id, token) to free. The old code treated the token as a
        // function and invoked it at the end of every exec.
        const lockToken = await lock?.acquireBrainLock?.('shell:exec');
        if (!lockToken) {
            throw new errors.VantError('ELOCK: could not acquire', { code: errors.CODES.LOCK_FAILED, retryable: true });
        }
        release = () => lock.releaseBrainLock?.('shell:exec', lockToken);
        _chargeEscrow(esc, 1);

        return await new Promise((resolve, reject) => {
            const args = {
                cwd: options.cwd || process.cwd(),
                env: { ...process.env, ...options.env },
                shell: false  // Don't use shell to prevent injection
            };

            // Parse command safely
            const parts = safeCmd.split(/\s+/);
            const bin = parts[0];
            const args2 = parts.slice(1);

            const child = cpSpawn(bin, args2, args);
            let stdout = '';
            let stderr = '';
            let stdoutLen = 0;
            let stderrLen = 0;
            let settled = false;
            let timer = null;
            const finish = (fn, value) => {
                if (settled) return;
                settled = true;
                if (timer) clearTimeout(timer);
                fn(value);
            };

            child.stdout?.on('data', d => {
                stdoutLen += d.length;
                if (stdoutLen > MAX_OUTPUT) {
                    child.kill();
                    finish(reject, new Error('EOUTPUT: output too large'));
                    return;
                }
                stdout += d;
            });

            // stderr is the same untrusted channel as stdout: cap it too, or a
            // command that prints in a loop buffers without bound.
            child.stderr?.on('data', d => {
                stderrLen += d.length;
                if (stderrLen > MAX_OUTPUT) {
                    child.kill();
                    finish(reject, new Error('EOUTPUT: output too large'));
                    return;
                }
                stderr += d;
            });

            timer = setTimeout(() => {
                child.kill();
                finish(reject, new Error('ETIMEOUT: command timed out'));
            }, timeout);

            child.on('close', code => {
                // EVENT: command executed
                _emit('shell:exec', { cmd: cmd.split(' ')[0], code, timestamp: Date.now() });
                finish(resolve, { code, stdout, stderr });
            });

            child.on('error', err => finish(reject, err));
        });
    } finally {
        if (holdId && esc && typeof esc.release === 'function') {
            try {
                esc.release(holdId);
            } catch (e) {
                _emit('shell:escrow-release-failed', { holdId, error: String((e && e.message) || e), timestamp: Date.now() });
            }
        }
        if (release) release();
    }
}

/**
 * Execute and capture output
 */
async function capture(cmd, options = {}) {
    const result = await exec(cmd, options);
    return result.stdout?.trim() || result.stderr?.trim() || '';
}

/**
 * Execute background command
 */
async function spawn(cmd, options = {}) {
    // Sandbox: canExec (base capability)
    const sb = _getSandbox();
    const qos = _getQoS();
    const esc = _getEscrow();
    const lock = _getLock();

    // Sudo: canShell? (permission layer)
    if (!sudo.can(_getTaskId?.() || 'default', 'shell')) {
        throw new errors.VantError('EPERM: shell not allowed by sudo', { code: errors.CODES.SUDO_DENIED, retryable: false });
    }
    if (sb && typeof sb.can === 'function' && !sb.can('canExec')) {
        throw new errors.VantError('EPERM: canExec not allowed', { code: errors.CODES.SANDBOX_EXEC_DENIED, retryable: false });
    }

    // QoS: rate limit (same preflight as exec; false is the limiter's refusal).
    const q = qos?.canProceed?.('exec');
    if (q === false) {
        throw new errors.VantError('E429: rate limited', { code: errors.CODES.RATE_LIMIT_EXCEEDED, retryable: true });
    }

    const safeCmd = _validateCommand(cmd);
    const spawnOpts = _validateSpawnOptions(options);
    const timeoutMs = options.timeout !== undefined ? _checkTimeout(options.timeout) : null;
    _audit('spawn', { cmd: safeCmd });

    let holdId = null;
    let release = null;
    try {
        // Escrow: budget availability + a real reservation, released in finally.
        if (esc) {
            if (typeof esc.canSpend !== 'function') {
                throw new errors.VantError('EBUDGET: escrow layer unavailable', { code: errors.CODES.SANDBOX_BUDGET_EXCEEDED, retryable: true });
            }
            let verdict;
            try {
                verdict = esc.canSpend('exec', 1);
            } catch (e) {
                verdict = { allowed: false, reason: (e && e.message) || 'budget check failed' };
            }
            const allowed = verdict && typeof verdict === 'object' ? verdict.allowed === true : verdict === true;
            if (!allowed) {
                throw new errors.VantError('EBUDGET: insufficient budget', { code: errors.CODES.SANDBOX_BUDGET_EXCEEDED, retryable: true });
            }
            if (typeof esc.hold === 'function') {
                const candidate = 'shell:spawn:' + process.pid + ':' + Date.now().toString(36) + ':' + Math.random().toString(36).slice(2, 8);
                let held;
                try {
                    held = esc.hold(candidate, { amount: 1, agent: 'exec' });
                } catch (e) {
                    held = { held: false, reason: (e && e.message) || 'hold failed' };
                }
                const okHold = held && typeof held === 'object' ? held.held === true : held === true;
                if (!okHold) {
                    throw new errors.VantError('EBUDGET: insufficient budget', { code: errors.CODES.SANDBOX_BUDGET_EXCEEDED, retryable: true });
                }
                holdId = (held && typeof held === 'object' && typeof held.holdId === 'string' && held.holdId) ? held.holdId : candidate;
            }
        }

        // Lock: serialize the spawn decision like exec, released in finally.
        const lockToken = await lock?.acquireBrainLock?.('shell:spawn');
        if (!lockToken) {
            throw new errors.VantError('ELOCK: could not acquire', { code: errors.CODES.LOCK_FAILED, retryable: true });
        }
        release = () => lock.releaseBrainLock?.('shell:spawn', lockToken);
        _chargeEscrow(esc, 1);

        const args = {
            cwd: spawnOpts.cwd,
            env: { ...process.env, ...spawnOpts.env },
            detached: true,
            shell: false,
            // Background output has no consumer; ignore it instead of letting
            // a detached child fill a pipe buffer without bound.
            stdio: 'ignore'
        };

        const parts = safeCmd.split(/\s+/);
        const child = cpSpawn(parts[0], parts.slice(1), args);
        if (timeoutMs !== null && Number.isFinite(Number(timeoutMs))) {
            const timer = setTimeout(() => {
                try { child.kill('SIGTERM'); } catch (e) { /* already gone */ }
            }, Math.max(0, Number(timeoutMs)));
            if (timer && typeof timer.unref === 'function') timer.unref();
        }
        child.unref();

        return { pid: child.pid, cmd: safeCmd };
    } finally {
        if (holdId && esc && typeof esc.release === 'function') {
            try {
                esc.release(holdId);
            } catch (e) {
                _emit('shell:escrow-release-failed', { holdId, error: String((e && e.message) || e), timestamp: Date.now() });
            }
        }
        if (release) release();
    }
}

module.exports = {
    // Core execution
    exec,
    spawn,
    capture,

    // Task context management
    setTaskId,
    getTaskId,
    _getTaskId,  // internal

    // Whitelist management
    setAllowedCommands,
    getAllowedCommands,
    getDefaultCommands,

    // Layer info
    getLayerStatus: () => ({
        name: 'Shell',
        type: 'shell',
        version: '0.8.6',
        enabled: true,
        secured: true,
        capabilities: ['exec', 'spawn', 'capture'],
        scopes: ['exec'],
        chain: ['sudo', 'sandbox', 'qos', 'escrow', 'lock', 'vaf', 'audit'],
        maxTimeout: MAX_TIMEOUT,
        defaultTimeout: DEFAULT_TIMEOUT
    }),
    getStatus: () => ({ enabled: true, taskId: _getTaskId(), allowed: getAllowedCommands() }),
    isOperationAllowed: (op) => ({ allowed: true, layer: 'Shell', operation: op }),

    // Multibrain

    // Multibrain Stack
};


