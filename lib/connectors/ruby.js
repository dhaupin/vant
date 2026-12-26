/**
 * Ruby Connector (v0.8.6)
 * Talk to Ruby from Vant via subprocess
 *
 * Usage:
 *   const compute = require('../../compute');
 *   const result = await compute.eval('puts 2 + 2', { lang: 'ruby' });
 */

const { BaseConnector } = require('./base');
const wire = require('./wire');
const errors = require('../error');

/**
 * JSON value -> Ruby literal. Double-quoted Ruby strings interpolate `#{}`,
 * so JSON.stringify(args) let argument data run Ruby code. Single-quoted
 * strings do not interpolate; only backslash and quote need escaping.
 */
function _rubyLiteral(value, seen) {
    if (value === null || value === undefined) return 'nil';
    if (typeof value === 'boolean') return value ? 'true' : 'false';
    if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'nil';
    if (typeof value === 'bigint') return String(value);
    if (typeof value === 'string') {
        return "'" + value.replace(/\\/g, '\\\\').replace(/'/g, "\\'") + "'";
    }
    if (typeof value !== 'object') return 'nil';
    const stack = seen || new WeakSet();
    if (stack.has(value)) {
        throw new errors.VantError('Ruby invoke arguments must not be circular', { code: errors.CODES.VAF_INPUT_INVALID });
    }
    stack.add(value);
    let out;
    if (Array.isArray(value)) {
        out = '[' + value.map(v => _rubyLiteral(v, stack)).join(', ') + ']';
    } else {
        out = '{' + Object.keys(value)
            .filter(k => value[k] !== undefined)
            .map(k => _rubyLiteral(k, stack) + ' => ' + _rubyLiteral(value[k], stack))
            .join(', ') + '}';
    }
    stack.delete(value);
    return out;
}

class RubyConnector extends BaseConnector {
    constructor(options = {}) {
        super(options);
        this.lang = 'ruby';
    }

    getLang() {
        return 'ruby';
    }

    getCmd() {
        return this._options.ruby || 'ruby';
    }

    getArgs(codeOrFile) {
        return ['-e', codeOrFile];
    }

    /**
     * Convert function name + args to Ruby code
     */
    _funcToCode(func, args) {
        const name = wire.identifier(func, 'function name');
        const literal = _rubyLiteral(args);
        const [module, method] = name.split('.');

        if (module && method) {
            return `
require '${module}'
result = ${module}.${method}(${literal})
puts result
`.trim();
        }

        // Generic fallback
        return `${name}(${literal})`;
    }

    /**
     * Invoke a Ruby function
     */
    async invoke(func, args = {}) {
        const code = this._funcToCode(func, args);
        return await this.execute(code);
    }

    /**
     * Evaluate Ruby code
     */
    async eval(code, options = {}) {
        return await this.execute(code, options);
    }

    /**
     * Run a Ruby file.
     *
     * (pass 168, pin-caught) `[scriptPath]` became `ruby -e ['/x.rb']`, so a
     * bespoke spawn body landed here. Pass 11 moved file mode into
     * BaseConnector (`getFileArgs`, default `[scriptPath, ...args]`, plus the
     * child deadline every verb shares), so `ruby <file> [args]` needs no
     * override at all - the same holds for php, julia, python and node.
     */

    /**
     * Check Ruby availability
     */
    async ping() {
        try {
            const result = await this.execute('puts 1', { timeout: 5000 });
            return result.success;
        } catch (e) {
            return false;
        }
    }
}

module.exports = new RubyConnector();