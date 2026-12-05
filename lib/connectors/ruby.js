/**
 * Ruby Connector (v0.8.6)
 * Talk to Ruby from Vant via subprocess
 *
 * Usage:
 *   const compute = require('../../compute');
 *   const result = await compute.eval('puts 2 + 2', { lang: 'ruby' });
 */

const { BaseConnector } = require('./base');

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
        const [module, method] = func.split('.');

        if (module && method) {
            return `
require '${module}'
result = ${module}.${method}(${JSON.stringify(args)})
puts result
`.trim();
        }

        // Generic fallback
        return `${func}(${JSON.stringify(args)})`;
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