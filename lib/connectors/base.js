/**
 * Base Connector (v0.8.6)
 * Base class for language connectors in /lib/connectors/
 *
 * Extend this for your language:
 *   const { BaseConnector } = require('../compute');
 *
 *   class PythonConnector extends BaseConnector {
 *     getLang() { return 'python'; }
 *     getCmd() { return 'python'; }
 *     getArgs() { return ['-c', this.code]; }
 *   }
 */

const { spawn } = require('child_process');

class BaseConnector {
    constructor(options = {}) {
        this._options = options;
        this._startTime = Date.now();
        this.version = '0.8.6';
        // Last MEASURED availability (see ping/getStatus). Unmeasured = false.
        this._available = false;
    }

    /**
     * Get language name - override in subclass
     */
    getLang() {
        return 'unknown';
    }

    /**
     * Get command to run - override in subclass
     * e.g., 'python', 'julia', 'cargo'
     */
    getCmd() {
        return this.getLang();
    }

    /**
     * Build arguments for subprocess - override in subclass
     */
    getArgs(codeOrFile) {
        return ['-c', codeOrFile];
    }

    /**
     * Build the argv for FILE mode - override when the interpreter needs a verb.
     * The default is the universal shape: every interpreter this repo ships
     * (python3 / ruby / php / julia / node) takes a script path positionally.
     *
     * The old run() fed the path through getArgs(), i.e. through `-c` / `-e` /
     * `-r` CODE mode - so file mode never worked anywhere but python, which
     * fixed it locally (pass 168) while julia / ruby / php kept the bug and go
     * silently dropped the caller's args.
     */
    getFileArgs(scriptPath, args = []) {
        return [scriptPath, ...args];
    }

    /**
     * Called before execute - override for setup
     */
    async setup() {
        // Override for one-time setup (e.g., compile Rust)
    }

    /**
     * Execute code in subprocess
     */
    async execute(codeOrFile, options = {}) {
        return this._launch(this.getCmd(), this.getArgs(codeOrFile), options);
    }

    /**
     * Spawn `cmd <args>` with the deadline and the stream collection every verb
     * shares. ONE path: code mode (execute), file mode (run), and every
     * subclass that overrides the argv all land here.
     */
    _launch(cmd, args, options = {}) {
        return new Promise((resolve, reject) => {
            const proc = spawn(cmd, args, {
                stdio: ['pipe', 'pipe', 'pipe'],
                env: { ...process.env, ...this._options.env }
            });

            let stdout = '';
            let stderr = '';

            // decode through the streams' StringDecoder: raw Buffer chunks
            // split multi-byte UTF-8 characters at pipe boundaries (U+FFFD)
            proc.stdout.setEncoding('utf8');
            proc.stderr.setEncoding('utf8');
            proc.stdout.on('data', d => stdout += d);
            proc.stderr.on('data', d => stderr += d);

            const timeout = options.timeout || 30000;
            const timer = setTimeout(() => {
                proc.kill();
                reject(new Error('Process timed out after ' + timeout + 'ms'));
            }, timeout);

            proc.on('close', code => {
                clearTimeout(timer);
                resolve({
                    code,
                    stdout: stdout.trim(),
                    stderr: stderr.trim(),
                    success: code === 0
                });
            });

            // (pass 166, pin-caught) spawn ENOENT (language not installed)
            // emits 'error' — without this handler it crashes the process.
            proc.on('error', err => {
                clearTimeout(timer);
                reject(err);
            });
        });
    }

    /**
     * Invoke a function (by name) with args - override
     */
    async invoke(func, args = {}) {
        // Convert func + args to executable code
        // Override in subclass to implement
        const code = this._funcToCode(func, args);
        return await this.execute(code);
    }

    /**
     * Convert function + args to code - override
     */
    _funcToCode(func, _args) {
        return `print("${func} not implemented")`;
    }

    /**
     * Evaluate raw code
     */
    async eval(code, options = {}) {
        return await this.execute(code, options);
    }

    /**
     * Run a script file - file mode, never code mode.
     *
     * `options.runTimeout` / `options.timeout` bound the child; the default
     * deadline is _launch's (30s). A child with no deadline is how a hung
     * interpreter eats a caller's whole budget.
     */
    async run(scriptPath, args = [], options = {}) {
        const opts = options && typeof options === 'object' ? options : {};
        return this._launch(this.getCmd(), this.getFileArgs(scriptPath, args), {
            // Per-call lever first, then the connector's own default (julia
            // raises it to 60s for cold-JIT), then _launch's 30s.
            timeout: opts.runTimeout || opts.timeout || this._options.runTimeout
        });
    }

    /**
     * Check if language is available
     */
    async ping() {
        try {
            const result = await this.execute('print(1)', { timeout: 5000 });
            this._available = result.success === true;
            return this._available;
        } catch (e) {
            this._available = false;
            return false;
        }
    }

    /**
     * Get status
     *
     * (round 67) `available` used to be the PROMISE from `ping()` - an object
     * field that is truthy no matter what the interpreter does, so
     * `if (conn.getStatus().available)` read a MISSING language as available
     * and `JSON.stringify` printed `{}`. It now reports the last MEASURED
     * answer: false until a ping has actually succeeded.
     */
    getStatus() {
        return {
            lang: this.getLang(),
            version: this.version,
            available: this._available === true
        };
    }
}

module.exports = {
    BaseConnector
};