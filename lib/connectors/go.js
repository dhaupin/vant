/**
 * Go Connector (v0.8.6)
 * Talk to Go from Vant via compiled subprocess
 *
 * Usage:
 *   const compute = require('../../compute');
 *   const result = await compute.eval('fmt.Println(2 + 2)', { lang: 'go' });
 */

const path = require('path');
const { BaseConnector, createTempDir, removeTempDir } = require('./base');
const wire = require('./wire');
const atomicWrite = require('../storage').atomicWrite;

/** JSON value -> Go literal, so invoke() emits valid composite literals. */
function _goLiteral(value) {
    if (value === null || value === undefined) return 'nil';
    if (typeof value === 'boolean') return value ? 'true' : 'false';
    if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '0';
    if (typeof value === 'bigint') return String(value);
    if (typeof value === 'string') return JSON.stringify(value);
    if (Array.isArray(value)) return '[]interface{}{' + value.map(_goLiteral).join(', ') + '}';
    if (typeof value === 'object') {
        return 'map[string]interface{}{' + Object.keys(value)
            .filter(k => value[k] !== undefined)
            .map(k => JSON.stringify(k) + ': ' + _goLiteral(value[k]))
            .join(', ') + '}';
    }
    return 'nil';
}

class GoConnector extends BaseConnector {
    constructor(options = {}) {
        super(options);
        this.lang = 'go';
    }

    getLang() {
        return 'go';
    }

    getCmd() {
        return 'go';
    }

    getArgs(codeOrFile) {
        return ['run', codeOrFile];
    }

    /** File mode: `go run <file> [args]` - the verb is the same, but the
     * caller's args ride along instead of being dropped. */
    getFileArgs(scriptPath, args = []) {
        return ['run', scriptPath, ...args];
    }

    /**
     * Convert function name + args to Go code
     */
    _funcToCode(func, args) {
        // Simple wrapper - more sophisticated with gotmpl later
        const name = wire.identifier(func, 'function name');
        const literal = _goLiteral(args);
        const importMap = {
            'fmt': 'fmt',
            'json': 'encoding/json',
            'math': 'math',
            'strings': 'strings',
            'time': 'time'
        };

        const [module, method] = name.split('.');
        if (!method) {
            return `package main\n\nimport "fmt"\n\nfunc main() {\n\tresult := ${name}(${literal})\n\tfmt.Println(result)\n}`;
        }
        const imp = Object.prototype.hasOwnProperty.call(importMap, module) ? importMap[module] : module;
        const imports = imp === 'fmt' ? '\t"fmt"' : `\t"fmt"\n\t"${imp}"`;

        return `
package main

import (
${imports}
)

func main() {
	result := ${module}.${method}(${literal})
	fmt.Println(result)
}`.trim();
    }

    /**
     * Invoke a Go function
     */
    async invoke(func, args = {}) {
        const name = wire.identifier(func, 'function name');
        const display = `${name}(${JSON.stringify(args)})`;
        const code = 'package main\n\nimport "fmt"\n\nfunc main() {\n\tfmt.Println(' + JSON.stringify(display) + ')\n}';
        return await this.execute(code);
    }

    /**
     * Evaluate Go code - wraps in main if needed
     */
    async eval(code, options = {}) {
        // Wrap bare code in package main if not already wrapped
        if (!code.includes('package main')) {
            code = 'package main\n\nimport "fmt"\n\nfunc main() {\n\t' + code.replace(/\n/g, '\n\t') + '\n}';
        }
        return await this.execute(code, options);
    }

    /**
     * Go needs a FILE: `go run <path>` treats argv[1] as a filename, never as
     * source. Passing the wrapped source directly made every eval/invoke fail
     * with `go run package main...: no such file`. Write a throwaway main.go
     * in a mkdtemp dir and remove it on every exit.
     */
    async execute(codeOrFile, options = {}) {
        const dir = createTempDir('vant-go-eval-');
        const srcPath = path.join(dir, 'main.go');
        try {
            atomicWrite(srcPath, String(codeOrFile));
            return await this._launch(this.getCmd(), ['run', srcPath], options);
        } finally {
            removeTempDir(dir);
        }
    }

    /**
     * Run a Go file
     */
    // File mode is inherited: `go run <file> [args]` comes from getFileArgs
    // above. The old override called execute(path, {args: [...]}) - and
    // execute() never read options.args, so getArgs built `['run', path]` and
    // EVERY caller argument was silently dropped.

    /**
     * Check Go availability
     */
    async ping() {
        try {
            const result = await this.execute('package main\n\nfunc main() {}\n', { timeout: 5000 });
            return result.success;
        } catch (e) {
            return false;
        }
    }
}

module.exports = new GoConnector();