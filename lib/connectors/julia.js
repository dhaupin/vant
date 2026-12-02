/**
 * Julia Connector (v0.8.6)
 * Talk to Julia from Vant via subprocess
 *
 * Usage:
 *   const compute = require('../../compute');
 *   const result = await compute.eval('println(2 + 2)', { lang: 'julia' });
 *   console.log(result.stdout);  // "4"
 */

const { BaseConnector } = require('./base');

/**
 * JSON value -> Julia literal. JSON's `{...}` is not Julia syntax, and a raw
 * `[...]` is a Vector (not a Matrix), so objects become `Dict(...)` and
 * arrays stay vectors. This is what makes the documented invoke() shape parse.
 */
function _juliaLiteral(value) {
    if (value === null || value === undefined) return 'nothing';
    if (typeof value === 'string') return JSON.stringify(value);
    if (typeof value === 'number') {
        if (Number.isNaN(value)) return 'NaN';
        if (value === Infinity) return 'Inf';
        if (value === -Infinity) return '-Inf';
        return String(value);
    }
    if (typeof value === 'boolean') return value ? 'true' : 'false';
    if (Array.isArray(value)) return '[' + value.map(_juliaLiteral).join(', ') + ']';
    if (typeof value === 'object') {
        const entries = Object.entries(value);
        if (entries.length === 0) return 'Dict{String,Any}()';
        return 'Dict(' + entries.map(([k, v]) =>
            `${JSON.stringify(k)} => ${_juliaLiteral(v)}`).join(', ') + ')';
    }
    return 'nothing';
}

class JuliaConnector extends BaseConnector {
    constructor(options = {}) {
        super(options);
        this.lang = 'julia';
    }

    getLang() {
        return 'julia';
    }

    getCmd() {
        return this._options.julia || 'julia';
    }

    getArgs(codeOrFile) {
        return ['-e', codeOrFile];
    }

    /**
     * Convert function name + args to Julia code
     */
    _funcToCode(func, args) {
        const [module, method] = func.split('.');

        if (module && method) {
            return `
using ${module}
result = ${method}(${_juliaLiteral(args)})
println(result)
`.trim();
        }

        // Generic fallback
        return `
result = ${func}(${_juliaLiteral(args)})
println(result)
`.trim();
    }

    /**
     * Invoke a Julia function
     */
    async invoke(func, args = {}) {
        const code = this._funcToCode(func, args);
        return await this.execute(code);
    }

    /**
     * Evaluate Julia code
     */
    async eval(code, options = {}) {
        return await this.execute(code, options);
    }

    /**
     * Run a Julia file.
     * (pass 168, pin-caught) This used to return the raw child process
     * handle ({ proc }) without awaiting output — callers got a half-baked
     * spawn, never a result shape. Now the standard { code, stdout, stderr,
     * success } contract like every other connector.
     *
     * (CI run 39307349873) The 60s default is only reachable past the
     * constructor opts before — a caller (like the runner pin on a cold
     * 2-core CI runner, where first-run JIT can blow past even 60s)
     * had no per-call lever. Options now ride the THIRD argument.
     */
    async run(scriptPath, args = [], options = {}) {
        const { spawn } = require('child_process');
        // (pass 169 CI-caught) first-run Julia JIT on a cold 2-core runner
        // can exceed 30s — timeout is now an option, default 60s.
        const timeout = options.runTimeout || this._options.runTimeout || 60000;
        return new Promise((resolve, reject) => {
            const proc = spawn(this.getCmd(), [scriptPath, ...args], {
                stdio: ['pipe', 'pipe', 'pipe'],
                env: { ...process.env, ...this._options.env }
            });
            let stdout = '', stderr = '';
            // decode through the streams' StringDecoder: raw Buffer chunks
            // split multi-byte UTF-8 characters at pipe boundaries (U+FFFD)
            proc.stdout.setEncoding('utf8');
            proc.stderr.setEncoding('utf8');
            proc.stdout.on('data', d => stdout += d);
            proc.stderr.on('data', d => stderr += d);
            const timer = setTimeout(() => {
                proc.kill();
                reject(new Error('julia run timed out'));
            }, timeout);
            proc.on('close', code => {
                clearTimeout(timer);
                resolve({ code, stdout: stdout.trim(), stderr: stderr.trim(), success: code === 0 });
            });
            proc.on('error', err => { clearTimeout(timer); reject(err); });
        });
    }
    /**
     * Check Julia availability
     */
    async ping() {
        try {
            const result = await this.execute('println(1)', { timeout: 5000 });
            return result.success;
        } catch (e) {
            return false;
        }
    }
}

module.exports = new JuliaConnector();