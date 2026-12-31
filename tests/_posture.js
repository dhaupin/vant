/**
 * A suite's capability posture, declared instead of inherited.
 *
 * `lib/gate.js` is strict by default for a NON-CLI entry (`_strictPolicy()`:
 * `enabled: !_isCliEntry()` when `VANT_GATE_STRICT` is unset), and a strict gate
 * denies an UNCONFIGURED sandbox. So a suite that performs a storage read or
 * write - a `FileStorage` write, a lease force-release - is refused
 * (`STORAGE_READ_DENIED` / `STORAGE_WRITE_DENIED`) unless it says which posture
 * it needs. That refusal is correct: it is the same default-deny an operator
 * gets on a locked install.
 *
 * The live-fire lanes exercise lease, mutex and crash behaviour, not
 * capabilities, so they declare a configured sandbox here rather than asking
 * the lane to relax `VANT_GATE_STRICT` - relaxing the lane would hide the
 * strict path from the one place that runs real timers and real kills.
 *
 * Children are separate processes with their own gate, so a child script that
 * touches storage prepends `PRELUDE`.
 */
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SANDBOX = path.join(ROOT, 'lib', 'sandbox');

/**
 * Configure this process's sandbox so storage reads/writes are allowed.
 * Anything else stays at the library default (deny).
 *
 * @param {Object} [extra] - additional capabilities to allow
 * @returns {Object} the capability set now in force
 */
function allowStorage(extra = {}) {
    const sandbox = require(SANDBOX);
    const caps = { canRead: true, canWrite: true, ...extra };
    sandbox.defaultSandbox.setCapabilities(caps);
    return sandbox.defaultSandbox.getCapabilities();
}

/**
 * Source line a child script prepends to declare the same posture.
 * @returns {string}
 */
const PRELUDE = `require(${JSON.stringify(path.join(__dirname, '_posture.js'))}).allowStorage();`;

module.exports = { allowStorage, PRELUDE, ROOT };
