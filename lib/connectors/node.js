/**
 * Node Connector (v0.8.6)
 * Run Node.js code from Vant
 *
 * Usage:
 *   const compute = require('../../compute');
 *   const result = await compute.eval('console.log(2 + 2)', { lang: 'node' });
 *   console.log(result.stdout);  // "4"
 *
 * Note: This is a light wrapper - most Vant code runs directly via require().
 * This is for running isolated code snippets safely via VM.
 *
 * (vant#588) TWO BOUNDARIES, stated honestly:
 *   1. PRIVILEGE - the in-thread vm posture from round 4: null-prototype
 *      context root, no host objects, `console` inside the context,
 *      `codeGeneration` disabled. `this.constructor.constructor('return
 *      process')()` cannot reach the host realm (pinned in
 *      tests/audit-round4.test.js).
 *   2. RESOURCES - a worker thread with `resourceLimits`: an allocation bomb
 *      dies with ERR_WORKER_OUT_OF_MEMORY instead of taking the process down,
 *      and the parent's deadline terminates a tight loop. Every execution
 *      leaves one audit row `{ codeHash, principal, durationMs, exit }` -
 *      never the code itself.
 *
 * It is DEFENCE IN DEPTH, not a jail. A determined attacker inside the
 * isolate still shares the process's privilege (fs, network) once the thread
 * is reachable; docs/security/threat-model.md says where the line is.
 */

const { BaseConnector } = require('./base');
const path = require('path');
const vm = require('vm');
const wire = require('./wire');

// Ceilings. Environment overrides let an operator tighten them per install;
// the defaults are small on purpose (a snippet that needs 96 MB is not a
// snippet). A value of 0 or a non-number falls back to the default.
const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_MEMORY_MB = 96;
const DEFAULT_YOUNG_MB = 16;
const DEFAULT_STACK_MB = 4;
// Grace between the vm's own timeout and the parent's hard kill, so a snippet
// that respects its deadline finishes and reports before the thread is cut.
const KILL_GRACE_MS = 250;

function _positiveInt(raw, fallback) {
    const n = parseInt(raw, 10);
    return Number.isFinite(n) && n > 0 ? n : fallback;
}

function _limits(opts = {}) {
    return {
        timeoutMs: _positiveInt(opts.timeout, _positiveInt(process.env.VANT_SANDBOX_TIMEOUT_MS, DEFAULT_TIMEOUT_MS)),
        memoryMb: _positiveInt(opts.memoryMb, _positiveInt(process.env.VANT_SANDBOX_MEMORY_MB, DEFAULT_MEMORY_MB)),
        youngMb: _positiveInt(opts.youngMb, _positiveInt(process.env.VANT_SANDBOX_YOUNG_MB, DEFAULT_YOUNG_MB)),
        stackMb: _positiveInt(opts.stackMb, _positiveInt(process.env.VANT_SANDBOX_STACK_MB, DEFAULT_STACK_MB))
    };
}

class NodeConnector extends BaseConnector {
    constructor(options = {}) {
        super(options);
        this.lang = 'node';
    }

    getLang() {
        return 'node';
    }

    getCmd() {
        return 'node';
    }

    /**
     * Convert function call to code
     */
    _funcToCode(func, args) {
        const name = wire.identifier(func, 'function name');
        const argStr = JSON.stringify(args);
        return `${name}(${argStr})`;
    }

    /**
     * Run untrusted code inside a hardened vm context, IN THIS THREAD.
     *
     * The context root is a NULL-PROTOTYPE object and no host objects are
     * injected; console lives INSIDE the context. `codeGeneration` is
     * disabled so `Function`/`eval` cannot mint code, and because nothing
     * from the host realm is reachable, the classic escape
     * `this.constructor.constructor('return process')()` cannot reach the
     * host Function constructor (pinned in tests/audit-round4.test.js). A
     * timeout bounds runaway loops.
     *
     * Kept as the fallback when a worker cannot be created (and as the
     * directly-pinned surface of the round-4 posture). The resource ceiling
     * is NOT available here - that is what `_runBounded` is for.
     */
    _runIsolated(code, timeout = DEFAULT_TIMEOUT_MS) {
        const context = vm.createContext(Object.create(null), {
            codeGeneration: { strings: false, wasm: false }
        });
        vm.runInContext(`
            var __log = [];
            var console = {
                log: function(){ __log.push(Array.prototype.slice.call(arguments).map(String).join(' ')); },
                error: function(){ __log.push('ERROR: ' + Array.prototype.slice.call(arguments).map(String).join(' ')); },
                warn: function(){ __log.push('WARN: ' + Array.prototype.slice.call(arguments).map(String).join(' ')); }
            };
        `, context, { timeout: 1000 });
        const readLog = () => {
            try { return vm.runInContext('__log.join("\\n")', context, { timeout: 1000 }); }
            catch (_e) { return ''; }
        };
        try {
            const ret = vm.runInContext(code, context, { timeout, filename: 'vant:compute:node' });
            return { stdout: readLog() || String(ret), success: true };
        } catch (e) {
            const logged = readLog();
            return { stderr: (logged ? logged + '\n' : '') + e.message, success: false };
        }
    }

    /**
     * (vant#588) Run one snippet in a worker with a memory ceiling and a hard
     * kill, and file ONE audit row for the execution.
     *
     * @param {string} code
     * @param {object} [opts] { timeout, memoryMb, youngMb, stackMb, principal }
     * @returns {Promise<{stdout?:string, stderr?:string, success:boolean,
     *                    exit:'ok'|'error'|'timeout'|'ceiling'|'worker-error',
     *                    codeHash:string, durationMs:number, memoryLimitMb:number}>}
     */
    _runBounded(code, opts = {}) {
        const limits = _limits(opts);
        const codeHash = this._codeHash(code);
        const principal = this._principal(opts);
        const started = Date.now();

        return new Promise((resolve) => {
            let worker;
            try {
                const { Worker } = require('worker_threads');
                worker = new Worker(path.join(__dirname, 'sandbox-worker.js'), {
                    workerData: { code, timeoutMs: limits.timeoutMs },
                    resourceLimits: {
                        maxOldGenerationSizeMb: limits.memoryMb,
                        maxYoungGenerationSizeMb: limits.youngMb,
                        stackSizeMb: limits.stackMb
                    },
                    // A worker inherits the parent's execArgv (a test runner's
                    // --test, an inspector flag). Start clean so a flag this
                    // run needs cannot leak a socket or a debugger into it.
                    execArgv: []
                });
            } catch (e) {
                // No worker support (or a refused one): the in-thread posture
                // still runs the code, and the row says the ceiling was absent.
                const res = this._runIsolated(code, limits.timeoutMs);
                return resolve(this._finish({
                    ...res,
                    exit: res.success ? 'ok' : 'error',
                    codeHash,
                    principal,
                    durationMs: Date.now() - started,
                    memoryLimitMb: limits.memoryMb,
                    ceiling: false
                }));
            }

            let settled = false;
            let hardKill = null;
            const settle = (res, exit) => {
                if (settled) return;
                settled = true;
                if (hardKill) clearTimeout(hardKill);
                try { worker.terminate(); } catch (_e) { /* already gone */ }
                resolve(this._finish({
                    ...res,
                    exit,
                    codeHash,
                    principal,
                    durationMs: Date.now() - started,
                    memoryLimitMb: limits.memoryMb,
                    ceiling: true
                }));
            };

            hardKill = setTimeout(() => {
                settle({
                    stderr: `Sandbox: execution exceeded ${limits.timeoutMs} ms and was terminated`,
                    success: false,
                    killed: true
                }, 'timeout');
            }, limits.timeoutMs + KILL_GRACE_MS);
            // A pending timer must not hold the process open on its own.
            if (hardKill.unref) hardKill.unref();

            worker.once('message', (msg) => {
                const success = !!(msg && msg.success);
                settle({
                    stdout: msg && msg.stdout,
                    stderr: msg && msg.stderr,
                    success
                }, success ? 'ok' : 'error');
            });
            worker.once('error', (err) => {
                const oom = err && (err.code === 'ERR_WORKER_OUT_OF_MEMORY' || /out of memory/i.test(err.message || ''));
                settle({
                    stderr: `Sandbox: ${oom ? 'memory ceiling ' + limits.memoryMb + ' MB exceeded' : (err && err.message) || 'worker error'}`,
                    success: false,
                    killed: oom
                }, oom ? 'ceiling' : 'worker-error');
            });
            worker.once('exit', (codeNum) => {
                // A thread that exits without a message and without an 'error'
                // is a kill we did not order (an OOM under some Node versions).
                if (settled) return;
                settle({
                    stderr: `Sandbox: worker exited (${codeNum}) without a result`,
                    success: false,
                    killed: true
                }, codeNum === 0 ? 'error' : 'ceiling');
            });
        });
    }

    /** sha256 of the executed source - the audit row names the code, not its bytes. */
    _codeHash(code) {
        try { return require('../hash').sha256(String(code)); }
        catch (e) { return null; }
    }

    _principal(opts = {}) {
        try { return require('../agent-isolation').principal({ principal: opts.principal }); }
        catch (e) { return 'default'; }
    }

    /**
     * One audit row per execution, best effort: a ledger failure must never
     * turn a completed evaluation into an error for the caller.
     */
    _finish(result) {
        try {
            require('../audit').log('compute:node:exec', {
                codeHash: result.codeHash,
                principal: result.principal,
                durationMs: result.durationMs,
                exit: result.exit,
                memoryLimitMb: result.memoryLimitMb
            });
        } catch (e) { /* the ledger never blocks a compute call */ }
        return result;
    }

    /**
     * Invoke a function with args - runs in VM for isolation
     */
    async invoke(func, args = {}) {
        return this._runBounded(this._funcToCode(func, args));
    }

    /**
     * Evaluate code in VM
     */
    async eval(code, options = {}) {
        return this._runBounded(code, options);
    }

    /**
     * Run a Node script file.
     *
     * Inherited from BaseConnector on purpose: the local copy spawned without
     * a deadline (a hung child rode forever) and duplicated the stream
     * collection. Base file mode is `node <file> [args]`, which is what the
     * copy did, plus the timer.
     */
    /**
     * Check Node availability
     */
    async ping() {
        return true; // We're running on Node!
    }
}

module.exports = new NodeConnector();
module.exports.NodeConnector = NodeConnector;
