/**
 * PHP Connector (v0.8.6)
 * Talk to PHP from Vant via subprocess
 *
 * Usage:
 *   const compute = require('../../compute');
 *   const result = await compute.eval('echo 2 + 2;', { lang: 'php' });
 */

const { BaseConnector } = require('./base');
const wire = require('./wire');
const errors = require('../error');

/**
 * JSON value -> PHP literal. Double-quoted PHP strings interpolate `$var` and
 * `{$...}`, so JSON.stringify(args) let argument data be evaluated. Single-
 * quoted strings are literal except for backslash and quote; objects become
 * associative arrays and arrays become PHP lists.
 */
function _phpLiteral(value, seen) {
    if (value === null || value === undefined) return 'null';
    if (typeof value === 'boolean') return value ? 'true' : 'false';
    if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'null';
    if (typeof value === 'bigint') return String(value);
    if (typeof value === 'string') {
        return "'" + value.replace(/\\/g, '\\\\').replace(/'/g, "\\'") + "'";
    }
    if (typeof value !== 'object') return 'null';
    const stack = seen || new WeakSet();
    if (stack.has(value)) {
        throw new errors.VantError('PHP invoke arguments must not be circular', { code: errors.CODES.VAF_INPUT_INVALID });
    }
    stack.add(value);
    let out;
    if (Array.isArray(value)) {
        out = '[' + value.map(v => _phpLiteral(v, stack)).join(', ') + ']';
    } else {
        out = '[' + Object.keys(value)
            .filter(k => value[k] !== undefined)
            .map(k => _phpLiteral(k, stack) + ' => ' + _phpLiteral(value[k], stack))
            .join(', ') + ']';
    }
    stack.delete(value);
    return out;
}

class PHPConnector extends BaseConnector {
    constructor(options = {}) {
        super(options);
        this.lang = 'php';
    }

    getLang() {
        return 'php';
    }

    getCmd() {
        return this._options.php || 'php';
    }

    getArgs(codeOrFile) {
        return ['-r', codeOrFile];
    }

    /**
     * Convert function name + args to PHP code
     */
    _funcToCode(func, args) {
        const name = wire.identifier(func, 'function name');
        const literal = _phpLiteral(args);
        const [module, method] = name.split('.');

        if (module && method) {
            return `
<?php
require_once '${module}.php';
$result = ${module}::${method}(${literal});
echo \$result;
`.trim();
        }

        // Generic fallback
        return `${name}(${literal});`;
    }

    /**
     * Invoke a PHP function
     */
    async invoke(func, args = {}) {
        const code = this._funcToCode(func, args);
        return await this.execute(code);
    }

    /**
     * Evaluate PHP code
     */
    async eval(code, options = {}) {
        // Wrap in <?php if missing
        if (!code.includes('<?php')) {
            code = '<?php\n' + code;
        }
        return await this.execute(code, options);
    }

    /**
     * Run a PHP file.
     *
     * (pass 168, pin-caught) `[scriptPath]` landed inside the -r code arg, so a
     * bespoke spawn body landed here. Pass 11 moved file mode into
     * BaseConnector (`getFileArgs` + the shared deadline), so `php file.php
     * args...` is the inherited path now.
     */

    /**
     * Check PHP availability
     */
    async ping() {
        try {
            const result = await this.execute('<?php echo 1;', { timeout: 5000 });
            return result.success;
        } catch (e) {
            return false;
        }
    }
}

module.exports = new PHPConnector();