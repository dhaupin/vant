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
const wire = require('./wire');

/** Julia double-quoted strings interpolate `$name` / `$(expr)`; escape every
 * dollar so argument data stays data. */
function _juliaString(value) {
    return JSON.stringify(value).replace(/\$/g, '\\$');
}

/**
 * JSON value -> Julia literal. JSON's `{...}` is not Julia syntax, and a raw
 * `[...]` is a Vector (not a Matrix), so objects become `Dict(...)` and
 * arrays stay vectors. This is what makes the documented invoke() shape parse.
 */
function _juliaLiteral(value) {
    if (value === null || value === undefined) return 'nothing';
    if (typeof value === 'string') return _juliaString(value);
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
            `${_juliaString(k)} => ${_juliaLiteral(v)}`).join(', ') + ')';
    }
    return 'nothing';
}

class JuliaConnector extends BaseConnector {
    constructor(options = {}) {
        super(options);
        this.lang = 'julia';
        // (pass 169 CI-caught) first-run Julia JIT on a cold 2-core runner can
        // blow past 30s. The 60s default lives on the CONNECTOR, so file mode
        // inherits it through BaseConnector.run's _options.runTimeout lever
        // instead of needing its own spawn body.
        if (!Number.isFinite(this._options.runTimeout)) this._options.runTimeout = 60000;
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
        const name = wire.identifier(func, 'function name');
        const literal = _juliaLiteral(args);
        const [module, method] = name.split('.');

        if (module && method) {
            return `
using ${module}
result = ${method}(${literal})
println(result)
`.trim();
        }

        // Generic fallback
        return `
result = ${name}(${literal})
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

    // Run a Julia file: inherited from BaseConnector (`getFileArgs` -> `julia
    // <file> [args]`). History, so the next reader does not re-add a spawn
    // body: pass 168 returned the raw child handle here (callers got a
    // half-baked spawn, never the { code, stdout, stderr, success } contract),
    // and CI run 39307349873 proved a cold 2-core runner's first-run JIT can
    // blow past 30s, which is why the 60s default now lives on this
    // connector's _options.runTimeout and BaseConnector.run threads the
    // caller's THIRD-argument runTimeout/timeout over it.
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