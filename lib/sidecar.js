/**
 * Shared Sidecar Runtime (pass 166) — spawn/health/post/stop for JIT-heavy
 * language bridges.
 *
 * WHY: subprocess-per-call connectors (BaseConnector.execute) pay the
 * language's startup cost on EVERY eval. For Julia that is a 2-30s JIT
 * compile per call — geometry/engine.js pays it on every complex
 * multiply. A sidecar pays it ONCE: a small HTTP process spawned on
 * localhost, health-checked, then eval'd via POST until stopped.
 *
 * PARITY (owner decision, pass 166): this runtime is deliberately SHARED —
 * both lib/connectors/ (SidecarConnector for compute.js) and lib/adapters/
 * (sidecar-hosted format bridges) use the same spawn/health/post/stop
 * machinery, so the two systems keep identical lifecycle semantics.
 *
 * SECURITY POSTURE (mirrors the MCP door):
 * - Bind LOOPBACK ONLY (127.0.0.1) unless VANT_SIDECAR_HOST overrides.
 * - Per-instance random token; every eval POST must carry it. Nothing
 *   else on the box can drive the sidecar without the token.
 * - The eval queue is BOUNDED (vant#605): one eval runs and a fixed number
 *   wait (64 by default, `maxQueuedEvals` overrides). The next caller is
 *   refused with E_SIDECAR_QUEUE_FULL rather than joining an unbounded
 *   promise chain. Drop-new: a call that was accepted is never dropped.
 * - The sidecar runs the language the operator already runs; sandbox
 *   capability gating stays at the compute.js layer (unchanged).
 * - `lang` becomes a FILE NAME (`connectors/<lang>-srv.jl`), so it is
 *   validated as one (vant#814): a plain segment only, and the DERIVED path
 *   is contained under lib/connectors. Without that, `lang:
 *   '../../../tmp/evil'` handed the interpreter a script outside the tree.
 *   An explicit `srvPath` is the caller's own path and stays the documented
 *   escape (it is a path the caller already holds, like `compute.run(script)`).
 *
 * Wire (both directions JSON):
 *   GET  /health  -> { ok: true, lang, contract }   (SRV-CONTRACT.md, vant#338)
 *   POST /eval    { token, code }  -> { ok, stdout, stderr, success }
 *   POST /stop    { token }        -> process exits 0
 */

const http = require('http');
const crypto = require('crypto');
const { spawn } = require('child_process');
const path = require('path');
const errors = require('./error');  // (pass 169) backbone wiring: coded errors

// (pass 169) Backbone wiring: sidecar lifecycle events on the shared bus.
let _event = null;
function _emit(event, data) {
    if (!_event) { try { _event = require('./event'); } catch (e) { return; } }
    if (_event && _event.emit) { _event.emit(event, data); }
}

const DEFAULT_TIMEOUT = 30000;
const START_TIMEOUT = 30000;   // Julia JITs on first /health — be patient
const HEALTH_INTERVAL = 200;
const DEFAULT_MAX_QUEUED_EVALS = 64;

const CONNECTORS_DIR = path.join(__dirname, 'connectors');

// (vant#814) A language name is a PATH SEGMENT here, never free text. The
// character class is deliberately narrow: an unknown-but-safe name (a language
// whose srv does not ship yet) still builds a path inside the tree and fails at
// spawn, which is the old behaviour; a name that could LEAVE the tree is
// refused before a path exists.
const LANG_SEGMENT = /^[a-z][a-z0-9_-]{0,31}$/;

function assertLang(lang) {
    if (typeof lang !== 'string' || !LANG_SEGMENT.test(lang)) {
        throw new errors.VantError(
            'sidecar language must be a plain name (a-z, digits, "_" or "-", 32 chars max), got '
            + JSON.stringify(lang),
            { code: errors.CODES.VAF_PATH_BLOCKED, retryable: false }
        );
    }
    return lang;
}

/** The derived srv path must stay under lib/connectors (defence in depth). */
function _containedSrvPath(fileName) {
    const resolved = path.resolve(CONNECTORS_DIR, fileName);
    if (!(resolved === CONNECTORS_DIR || resolved.startsWith(CONNECTORS_DIR + path.sep))) {
        throw new errors.VantError('sidecar srv path escapes lib/connectors: ' + resolved,
            { code: errors.CODES.VAF_PATH_BLOCKED, retryable: false });
    }
    return resolved;
}

/**
 * Build a sidecar spec for a language. Centralized so callers cannot
 * disagree about command/port/token derivation.
 * @param {string} lang - 'julia' | 'rust' | 'python' (srv scripts live in
 *   lib/connectors/<lang>-srv.jl etc.)
 * @param {object} opts - { port?, host?, token?, srvPath?, env? }
 */
function buildSpec(lang, opts = {}) {
    const safeLang = assertLang(lang);
    const srvPath = opts.srvPath || _containedSrvPath(safeLang + '-srv.jl');
    return {
        lang,
        srvPath,
        host: opts.host || process.env.VANT_SIDECAR_HOST || '127.0.0.1',
        port: opts.port || 0,               // 0 = ask the OS for a free port
        token: opts.token || crypto.randomBytes(16).toString('hex'),
        startTimeout: opts.startTimeout || START_TIMEOUT,
        maxQueuedEvals: opts.maxQueuedEvals,
        env: opts.env || {}
    };
}

/**
 * (pass 168) Compiled-language sidecars. `rust` is not an interpreter —
 * its srv is a cargo project (lib/connectors/rust-srv/) that must be built
 * once and cached, then spawned as the BINARY. buildSpec maps lang -> the
 * actual spawn target: an interpreter plus script for scripted languages,
 * the prebuilt binary for compiled ones (compiled flag tells spawnAndWait).
 * @param {string} lang
 * @param {object} opts - buildSpec options
 */
const COMPILED_LANGS = {
    rust: {
        // srv source project; binary is built into it under target/release/
        crate: path.join(__dirname, 'connectors', 'rust-srv'),
        binName: 'rust-srv'
    }
};

function buildCompiledSpec(lang, opts = {}) {
    // (vant#814) OWN property, not a bare index: `COMPILED_LANGS['__proto__']`
    // answers Object.prototype (truthy) and every later `meta.crate` read is
    // undefined - a raw TypeError instead of "no compiled srv for this
    // language". Same registry-object class as lib/record-alg (round 186j).
    if (typeof lang !== 'string' || !Object.prototype.hasOwnProperty.call(COMPILED_LANGS, lang)) return null;
    const meta = COMPILED_LANGS[lang];
    const binPath = opts.srvPath ||
        path.join(meta.crate, 'target', 'release', meta.binName);
    return {
        lang,
        srvPath: binPath,
        crate: meta.crate,
        compiled: true,
        host: opts.host || process.env.VANT_SIDECAR_HOST || '127.0.0.1',
        port: opts.port || 0,
        token: opts.token || crypto.randomBytes(16).toString('hex'),
        startTimeout: opts.startTimeout || START_TIMEOUT,
        maxQueuedEvals: opts.maxQueuedEvals,
        env: opts.env || {}
    };
}

/**
 * (pass 168) Build a compiled-language srv binary once per process via
 * `cargo build --release` in its crate. Cached in-memory — the FIRST
 * sidecar start pays the compile, later starts (and later evals) do not.
 * @returns {string} path to the built binary
 */
const _builtBins = new Map();

// One in-flight eval per sidecar. Julia's eval captures global stdout/stderr
// with redirect_stdout/redirect_stderr, so two overlapping POSTs would race
// the same process-wide streams and could return each other's output. The
// adapters use this runtime too, so the queue belongs here, not in a caller.
const _evalQueues = new Map();
// One counter per sidecar: how many evals are WAITING behind the running
// one. The running eval is not counted (it already owns the queue head).
const _evalWaiting = new Map();
function _evalKey(spec) {
    return `${spec.host}:${spec.port}:${spec.token}`;
}
function _maxQueuedEvals(spec) {
    return Number.isInteger(spec.maxQueuedEvals) && spec.maxQueuedEvals >= 0
        ? spec.maxQueuedEvals
        : DEFAULT_MAX_QUEUED_EVALS;
}
function _serializeEval(spec, fn) {
    const key = _evalKey(spec);
    const prev = _evalQueues.get(key);
    const waiting = Boolean(prev);
    if (waiting) {
        const queued = _evalWaiting.get(key) || 0;
        if (queued >= _maxQueuedEvals(spec)) {
            // Drop-new: an accepted call is never dropped, and a refused
            // call never joins the chain.
            throw new errors.VantError(
                'sidecar eval queue is full (' + queued + ' waiting) for ' + key.replace(/:[^:]+$/, ':***'),
                { code: 'E_SIDECAR_QUEUE_FULL', retryable: true, statusCode: 429,
                  details: { queued, maxQueuedEvals: _maxQueuedEvals(spec) } }
            );
        }
        _evalWaiting.set(key, queued + 1);
    }
    const run = (prev || Promise.resolve()).catch(() => {}).then(fn);
    const done = () => {
        if (waiting) {
            const queued = _evalWaiting.get(key) || 0;
            if (queued <= 1) _evalWaiting.delete(key);
            else _evalWaiting.set(key, queued - 1);
        }
        if (_evalQueues.get(key) === run) {
            _evalQueues.delete(key);
            _evalWaiting.delete(key);
        }
    };
    run.then(done, done);
    _evalQueues.set(key, run);
    return run;
}
async function buildCompiledSrv(lang) {
    const meta = typeof lang === 'string' && Object.prototype.hasOwnProperty.call(COMPILED_LANGS, lang)
        ? COMPILED_LANGS[lang] : null;
    if (!meta) throw new errors.VantError('no compiled srv for language: ' + lang, { code: errors.CODES.CONFIG_MISSING });
    if (_builtBins.has(lang)) return _builtBins.get(lang);
    const { execFile } = require('child_process');
    const binPath = path.join(meta.crate, 'target', 'release', meta.binName);
    // Skip the build if a previous install left a fresh binary in place.
    try {
        const st = require('fs').statSync(binPath);
        const src = require('fs').statSync(path.join(meta.crate, 'src', 'main.rs'));
        if (st.mtimeMs >= src.mtimeMs) {
            _builtBins.set(lang, binPath);
            return binPath;
        }
    } catch (e) { /* first build */ }
    await new Promise((resolve, reject) => {
        execFile('cargo', ['build', '--release'], {
            cwd: meta.crate,
            env: process.env,
            timeout: 300000
        }, (err, stdout, stderr) => {
            if (err) {
                reject(new Error('cargo build failed for ' + lang + ' srv: '
                    + (stderr || err.message).slice(-300)));
            } else resolve();
        });
    });
    _builtBins.set(lang, binPath);
    return binPath;
}

/**
 * Unified spec builder: dispatches to buildCompiledSpec for compiled
 * languages (rust), buildSpec otherwise.
 */
function specFor(lang, opts = {}) {
    return buildCompiledSpec(lang, opts) || buildSpec(lang, opts);
}

/**
 * (pass 168) Ensure a compiled srv binary exists, then return the spawn
 * target as [cmd, ...args]. For interpreted languages that is
 * [lang, srvPath]; for compiled ones it is [binPath] after buildCompiledSrv.
 * @returns {Promise<[string, string[]]>}
 */
async function spawnTarget(spec) {
    if (spec.compiled) {
        const bin = await buildCompiledSrv(spec.lang);
        return [bin, [String(spec.token)]];
    }
    return [spec.lang, [spec.srvPath, String(spec.token)]];
}

/**
 * POST JSON, return parsed body. Rejects on transport error; callers
 * decide policy (fail-open/fallback vs throw).
 */
function post(spec, pathname, payload, timeoutMs = DEFAULT_TIMEOUT) {
    return new Promise((resolve, reject) => {
        const body = JSON.stringify(payload);
        const req = http.request({
            host: spec.host,
            port: spec.port,
            path: pathname,
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(body),
                'x-sidecar-token': spec.token
            },
            timeout: timeoutMs
        }, (res) => {
            let raw = '';
            res.on('data', d => raw += d);
            res.on('end', () => {
                try {
                    resolve(JSON.parse(raw));
                } catch (e) {
                    reject(new Error('sidecar returned non-JSON: ' + raw.slice(0, 120)));
                }
            });
        });
        req.on('timeout', () => { req.destroy(new Error('sidecar POST timed out')); });
        req.on('error', reject);
        req.write(body);
        req.end();
    });
}

/**
 * Health probe. Resolves true only when /health answers with ok:true and
 * the expected lang (a stray process on the port must not count).
 */
function healthy(spec) {
    return new Promise((resolve) => {
        const req = http.get({
            host: spec.host,
            port: spec.port,
            path: '/health',
            timeout: 2000,
            headers: { 'x-sidecar-token': spec.token }
        }, (res) => {
            let raw = '';
            res.on('data', d => raw += d);
            res.on('end', () => {
                try {
                    const body = JSON.parse(raw);
                    resolve(res.statusCode === 200 && body.ok === true && body.lang === spec.lang);
                } catch (e) { resolve(false); }
            });
        });
        req.on('timeout', () => { req.destroy(); resolve(false); });
        req.on('error', () => resolve(false));
    });
}

/**
 * Spawn the sidecar process for a spec and wait until /health is ok.
 * The srv script is expected to print its bound port on stdout as the
 * LAST line ("SIDECAR_PORT=<n>") so port 0 (OS-assigned) works.
 * @returns {{ proc, spec }} handle — caller owns proc.on('exit') logging
 *   and stop().
 */
async function spawnAndWait(spec) {
    const [cmd, args] = await spawnTarget(spec);
    const proc = spawn(cmd, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, ...spec.env }
    });

    let stderr = '';
    proc.stderr.on('data', d => stderr += d);

    _emit('sidecar:spawning', { lang: spec.lang, host: spec.host, compiled: !!spec.compiled, timestamp: Date.now() });
    const port = await new Promise((resolve, reject) => {
        let stdout = '';
        let settled = false;
        const done = (fn, arg) => { if (!settled) { settled = true; fn(arg); } };
        const timer = setTimeout(() => done(reject, new Error(
            'sidecar start timed out after ' + spec.startTimeout + 'ms' +
            (stderr ? ' — stderr: ' + stderr.slice(-200) : ''))), spec.startTimeout);

        // (pass 166, pin-caught) spawn ENOENT (language not installed) emits
        // 'error' — without this handler it crashes the whole process.
        proc.on('error', (err) => {
            clearTimeout(timer);
            done(reject, new Error('sidecar spawn failed: ' + err.message));
        });
        proc.stdout.on('data', (d) => {
            stdout += d;
            const m = stdout.match(/SIDECAR_PORT=(\d+)\s*$/m);
            if (m) {
                clearTimeout(timer);
                done(resolve, parseInt(m[1], 10));
            }
        });
        proc.on('exit', (code) => {
            clearTimeout(timer);
            done(reject, new Error('sidecar exited during startup (code ' + code + ')' +
                (stderr ? ' — stderr: ' + stderr.slice(-200) : '')));
        });
    });

    const liveSpec = Object.assign({}, spec, { port });

    // Health-poll until the language runtime answers (Julia JITs on first
    // request; START_TIMEOUT bounds the whole wait).
    const deadline = Date.now() + spec.startTimeout;
    while (Date.now() < deadline) {
        if (await healthy(liveSpec)) {
            _emit('sidecar:ready', { lang: spec.lang, port: liveSpec.port, pid: proc.pid, timestamp: Date.now() });
            return { proc, spec: liveSpec };
        }
        await new Promise(r => setTimeout(r, HEALTH_INTERVAL));
    }
    proc.kill();
    throw new errors.VantError('sidecar never became healthy on :' + liveSpec.port,
        { code: errors.CODES.SERVER_START_FAILED, retryable: true });
}

/**
 * Eval code on a running sidecar. Returns the BaseConnector-compatible
 * result shape so compute.js needs zero adaptation:
 *   { code: 0, stdout, stderr, success }
 */
async function evalOn(spec, code, timeoutMs = DEFAULT_TIMEOUT) {
    return _serializeEval(spec, async () => {
        const res = await post(spec, '/eval', { token: spec.token, code }, timeoutMs);
        _emit('sidecar:eval', { lang: spec.lang, ok: !!(res && res.ok), success: !!(res && res.ok), timestamp: Date.now() });
        if (!res || res.ok !== true) {
            return {
                code: 1,
                stdout: '',
                stderr: (res && res.stderr) || 'sidecar eval failed',
                success: false
            };
        }
        return { code: 0, stdout: (res.stdout || '').trim(), stderr: (res.stderr || '').trim(), success: true };
    });
}

/**
 * Ask the sidecar to exit cleanly. Fire-and-forget safe.
 */
async function stop(spec) {
    try {
        await post(spec, '/stop', { token: spec.token }, 2000);
        _emit('sidecar:stopped', { lang: spec.lang, port: spec.port, timestamp: Date.now() });
    } catch (e) { /* already gone — fine */ }
}

module.exports = {
    assertLang, buildSpec, buildCompiledSpec, specFor, buildCompiledSrv, spawnTarget, spawnAndWait, post, healthy, evalOn, stop, DEFAULT_TIMEOUT, DEFAULT_MAX_QUEUED_EVALS };
