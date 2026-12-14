/**
 * Sandbox worker (vant#588)
 *
 * Runs ONE piece of untrusted code in its own thread + isolate so the parent
 * can bound and kill it:
 *
 *   - MEMORY: the parent hands `resourceLimits` to `new Worker`, and this
 *     thread's isolate dies with `ERR_WORKER_OUT_OF_MEMORY` at that ceiling.
 *     A `vm` timeout bounds wall clock only; an allocation loop used to take
 *     the whole process with it.
 *   - CPU/TIME: the parent's timer terminates this thread at the deadline, so
 *     a tight loop is killed even when it never yields.
 *
 * The hardening INSIDE the thread is the round-4 posture, unchanged: the
 * context root is a null-prototype object, no host objects are injected,
 * `console` lives inside the context, and `codeGeneration` is disabled. That
 * keeps the R4-1 escape closed in BOTH realms. It is NOT a privilege
 * boundary: this is a thread, not a jail (docs/security/threat-model.md).
 *
 * Protocol (parent <-> worker):
 *   workerData: { code, timeoutMs }
 *   message:    { stdout, stderr, success, threw }
 */

'use strict';

const { parentPort, workerData } = require('worker_threads');
const vm = require('vm');

function main() {
    const code = workerData && typeof workerData.code === 'string' ? workerData.code : '';
    const timeoutMs = Number(workerData && workerData.timeoutMs) > 0 ? Number(workerData.timeoutMs) : 5000;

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
        const ret = vm.runInContext(code, context, { timeout: timeoutMs, filename: 'vant:compute:node' });
        parentPort.postMessage({ stdout: readLog() || String(ret), success: true, threw: false });
    } catch (e) {
        const logged = readLog();
        parentPort.postMessage({
            stderr: (logged ? logged + '\n' : '') + (e && e.message ? e.message : String(e)),
            success: false,
            threw: true
        });
    }
}

main();
