/**
 * Python Connector (v0.8.6)
 * Talk to Python from Vant via subprocess
 *
 * Usage:
 *   const compute = require('../../compute');
 *   const result = await compute.eval('print(2 + 2)', { lang: 'python' });
 *   console.log(result.stdout);  // "4"
 */

const { BaseConnector } = require('./base');
const wire = require('./wire');
const errors = require('../error');

/**
 * JSON value -> Python literal. JSON's true/false/null are NameErrors in
 * Python and JSON's object braces are not Python dict syntax. Strings ride
 * JSON.stringify (double-quoted, escaped) - Python does not interpolate them.
 */
function _pyLiteral(value, seen) {
    if (value === null || value === undefined) return 'None';
    if (typeof value === 'boolean') return value ? 'True' : 'False';
    if (typeof value === 'number') {
        if (Number.isNaN(value)) return 'float("nan")';
        if (value === Infinity) return 'float("inf")';
        if (value === -Infinity) return 'float("-inf")';
        return String(value);
    }
    if (typeof value === 'bigint') return String(value);
    if (typeof value === 'string') return JSON.stringify(value);
    if (typeof value !== 'object') return 'None';
    const stack = seen || new WeakSet();
    if (stack.has(value)) {
        throw new errors.VantError('Python invoke arguments must not be circular', { code: errors.CODES.VAF_INPUT_INVALID });
    }
    stack.add(value);
    let out;
    if (Array.isArray(value)) {
        out = '[' + value.map(v => _pyLiteral(v, stack)).join(', ') + ']';
    } else {
        out = '{' + Object.keys(value)
            .filter(k => value[k] !== undefined)
            .map(k => JSON.stringify(k) + ': ' + _pyLiteral(value[k], stack))
            .join(', ') + '}';
    }
    stack.delete(value);
    return out;
}

class PythonConnector extends BaseConnector {
    constructor(options = {}) {
        super(options);
        this.lang = 'python';
    }

    getLang() {
        return 'python';
    }

    getCmd() {
        // Allow configured Python path or default
        return this._options.python || 'python3';
    }

    getArgs(codeOrFile) {
        return ['-c', codeOrFile];
    }

    /**
     * Convert function name + args to Python code
     */
    _funcToCode(func, args) {
        const name = wire.identifier(func, 'function name');
        const literal = _pyLiteral(args);

        // Common function shortcuts
        const shortcuts = {
            'numpy.linalg.eig': 'import numpy as np; np.linalg.eig(__ARGS__)',
            'numpy.linalg.svd': 'import numpy as np; np.linalg.svd(__ARGS__)',
            'json.dump': 'import json; json.dump(__ARGS__)',
            'json.load': 'import json; json.load(__ARGS__)'
        };

        if (Object.prototype.hasOwnProperty.call(shortcuts, name)) {
            return shortcuts[name].replace('__ARGS__', () => literal);
        }

        // Generic: try as module.function
        const [module, method] = name.split('.');

        if (module && method) {
            return `
import ${module};
result = ${module}.${method}(${literal});
print(result)
`.trim();
        }

        // Fallback: just try to call it
        return `
result = ${name}(${literal});
print(result)
`.trim();
    }

    /**
     * Invoke a Python function
     */
    async invoke(func, args = {}) {
        const code = this._funcToCode(func, args);
        return await this.execute(code);
    }

    /**
     * Evaluate Python code
     */
    async eval(code, options = {}) {
        return await this.execute(code, options);
    }

    /**
     * Run a Python file.
     *
     * (pass 168, pin-caught) This once passed an ARRAY [scriptPath] into
     * execute() as codeOrFile, so getArgs produced `python3 -c
     * ['/tmp/x.py']` - a guaranteed SyntaxError. The fix was a bespoke spawn
     * body HERE; pass 11 moved file mode into BaseConnector (#getFileArgs,
     * default `[scriptPath, ...args]`) so every interpreter shares one path
     * and one deadline. Python needs no override: `python3 <file> [args]`.
     */
    /**
     * Check Python availability
     */
    async ping() {
        try {
            const result = await this.execute('print(1)', { timeout: 5000 });
            return result.success;
        } catch (e) {
            return false;
        }
    }
}

module.exports = new PythonConnector();