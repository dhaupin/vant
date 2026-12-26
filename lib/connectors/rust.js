/**
 * Rust Connector (pass 168)
 * Talk to Rust from Vant via subprocess (rustc single-file compile+run)
 *
 * The sidecar half of this bridge is lib/connectors/rust-srv/ (a compiled
 * srv spawned by lib/sidecar.js — see SidecarConnector). This module is
 * the subprocess fallback: every eval compiles a single-file snippet with
 * rustc (no cargo project, no registry) and runs it.
 *
 * Usage:
 *   const compute = require('../compute');
 *   const result = await compute.evaluate('println!("{}", 2 + 2);', { lang: 'rust' });
 *   console.log(result.stdout);  // "4"
 *
 * Bare statements are wrapped in `fn main()` automatically — pass complete
 * statements, the same contract rust-srv's eval speaks.
 */

const path = require('path');
const { BaseConnector, MAX_OUTPUT_BYTES, createTempDir, removeTempDir } = require('./base');
const errors = require('../error');
const wire = require('./wire');

/** A plain Rust string literal for generated code (no raw delimiters to break). */
function _rustStringLiteral(text) {
    let out = '"';
    for (const ch of String(text)) {
        const cp = ch.codePointAt(0);
        if (ch === '\\') out += '\\\\';
        else if (ch === '"') out += '\\"';
        else if (ch === '\n') out += '\\n';
        else if (ch === '\r') out += '\\r';
        else if (ch === '\t') out += '\\t';
        else if (cp < 0x20 || cp === 0x7f) out += '\\u{' + cp.toString(16) + '}';
        else if (cp >= 0xd800 && cp <= 0xdfff) out += '\\u{fffd}';
        else out += ch;
    }
    return out + '"';
}

// (pass 168, CI gate) House rule: no bare fs.writeFileSync outside the
// storage.js atomic helper. The snippet is throwaway, but the helper is
// one require — use it like every other lib writer.
const atomicWrite = require('../storage').atomicWrite;

class RustConnector extends BaseConnector {
    constructor(options = {}) {
        super(options);
        this.lang = 'rust';
    }

    getLang() {
        return 'rust';
    }

    getCmd() {
        return this._options.rustc || 'rustc';
    }

    /**
     * Legacy BaseConnector.execute()/getArgs() has no safe Rust meaning:
     * there is no interpreter for `codeOrFile`, and returning rustc argv here
     * wrote the compiled binary to a predictable shared /tmp path with no
     * cleanup. eval()/run() own the compile-then-run lifecycle in private
     * mkdtemp directories, so the legacy path refuses typed instead.
     */
    getArgs(_codeOrFile) {
        throw new errors.VantError(
            'RustConnector has no code-mode execute path; call eval() or run() so compilation and cleanup stay in a private temporary directory',
            { code: errors.CODES.NOT_IMPLEMENTED, retryable: false }
        );
    }

    /**
     * Spawn a process with stdout/stderr capture (BaseConnector.execute
     * semantics, parameterized so compile and run share one implementation).
     */
    _spawn(cmd, args, timeout) {
        const { spawn } = require('child_process');
        return new Promise((resolve, reject) => {
            const proc = spawn(cmd, args, {
                stdio: ['pipe', 'pipe', 'pipe'],
                env: { ...process.env, ...this._options.env }
            });
            let stdout = '';
            let stderr = '';
            let stdoutBytes = 0;
            let stderrBytes = 0;
            let settled = false;
            let timer = null;
            const kill = () => { try { proc.kill('SIGKILL'); } catch (_e) { /* already gone */ } };
            const settle = (fn, value) => {
                if (settled) return;
                settled = true;
                if (timer) clearTimeout(timer);
                fn(value);
            };
            const collect = (stream, chunk) => {
                if (settled) return;
                const bytes = Buffer.byteLength(chunk, 'utf8');
                if (stream === 'stdout') {
                    stdoutBytes += bytes;
                    if (stdoutBytes > MAX_OUTPUT_BYTES) {
                        kill();
                        return settle(reject, new Error('Process output exceeded ' + MAX_OUTPUT_BYTES + ' bytes on stdout'));
                    }
                    stdout += chunk;
                } else {
                    stderrBytes += bytes;
                    if (stderrBytes > MAX_OUTPUT_BYTES) {
                        kill();
                        return settle(reject, new Error('Process output exceeded ' + MAX_OUTPUT_BYTES + ' bytes on stderr'));
                    }
                    stderr += chunk;
                }
            };
            // decode through the streams' StringDecoder: raw Buffer chunks
            // split multi-byte UTF-8 characters at pipe boundaries (U+FFFD)
            proc.stdout.setEncoding('utf8');
            proc.stderr.setEncoding('utf8');
            proc.stdout.on('data', d => collect('stdout', d));
            proc.stderr.on('data', d => collect('stderr', d));
            timer = setTimeout(() => {
                kill();
                settle(reject, new Error('Process timed out after ' + timeout + 'ms'));
            }, timeout);
            proc.on('close', code => settle(resolve, { code, stdout: stdout.trim(), stderr: stderr.trim(), success: code === 0 }));
            // (pass 166 pin lesson) ENOENT emits 'error' — handle it or crash.
            proc.on('error', err => settle(reject, err));
        });
    }

    /**
     * Compile a single-file snippet with rustc and run it.
     * Bare code (no `fn main`) is wrapped in `fn main() { ... }`.
     */
    async eval(code, options = {}) {
        const timeout = options.timeout || 30000;
        const src = code.includes('fn main')
            ? code
            : 'fn main() {\n' + code + '\n}\n';

        const dir = createTempDir('vant-rust-eval-');
        const srcPath = path.join(dir, 'main.rs');
        const binPath = path.join(dir, 'eval-bin');
        atomicWrite(srcPath, src);

        try {
            const rustc = this.getCmd();
            const compile = await this._spawn(
                rustc, ['--edition', '2021', '-O', '-o', binPath, srcPath], timeout);

            if (!compile.success) {
                return {
                    code: compile.code || 1,
                    stdout: compile.stdout,
                    stderr: compile.stderr || ('rustc exited ' + compile.code),
                    success: false
                };
            }

            return await this._spawn(binPath, [], timeout);
        } finally {
            removeTempDir(dir);
        }
    }

    /**
     * Invoke a function — Rust has no runtime reflection; invoke() generates
     * a compilable statement describing the call for the caller to refine.
     */
    async invoke(func, args = {}) {
        const name = wire.identifier(func, 'function name');
        const display = `${name}(${JSON.stringify(args)})`;
        const code = `println!("{}", ${_rustStringLiteral(display)});`;
        return await this.eval(code);
    }

    /**
     * Run a Rust file (compile + execute)
     */
    async run(scriptPath, args = [], options = {}) {
        const opts = options && typeof options === 'object' ? options : {};
        const timeout = opts.runTimeout ?? opts.timeout ?? this._options.runTimeout ?? 30000;
        // A mkdtemp dir, not a predictable /tmp/vant-rust-<pid>-<ms> name.
        const dir = createTempDir('vant-rust-run-');
        const binPath = path.join(dir, 'eval-bin');
        try {
            const compile = await this._spawn(
                this.getCmd(), ['--edition', '2021', '-O', '-o', binPath, scriptPath], timeout);
            if (!compile.success) {
                return {
                    code: compile.code || 1,
                    stdout: compile.stdout,
                    stderr: compile.stderr || ('rustc exited ' + compile.code),
                    success: false
                };
            }
            return await this._spawn(binPath, args, timeout);
        } finally {
            removeTempDir(dir);
        }
    }

    /**
     * Check rustc availability
     */
    async ping() {
        try {
            const result = await this.eval('println!("{}", 1);', { timeout: 10000 });
            return result.success;
        } catch (e) {
            return false;
        }
    }
}

module.exports = { RustConnector };
