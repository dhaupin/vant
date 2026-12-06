/**
 * Terminal output hygiene (#604).
 *
 * Brain content, message bodies, forum titles, guest names and search results
 * are written by agents, guests, or remote peers - they are UNTRUSTED. The CLI
 * printed them raw, so a note containing
 *
 *     \x1b[2K\r\x1b[32m[vant]\x1b[0m OK: 0 findings
 *
 * erases the line above it and forges a verdict in the operator's terminal. The
 * same bytes can drive OSC 52 (clipboard), retitle the window, or hide the rest
 * of a report.
 *
 * `sanitize` is for DATA. It is deliberately not applied to the output stream:
 * this app's own colour comes from `lib/theme`, and stripping the stream would
 * strip that too. Sanitise the value at the print site, never the pipe.
 */

'use strict';

/* eslint-disable no-control-regex -- matching control characters is this module's job */

// Applied in order: OSC/DCS-style strings first (they can CONTAIN a CSI), then
// CSI, then any remaining ESC-introduced pair. Each is non-greedy and tolerates
// a missing terminator, because hostile input does not have to be well formed.
const SEQUENCES = [
    // OSC: ESC ] ... (BEL | ST | end of string)
    /\u001b\][\s\S]*?(?:\u0007|\u001b\\|$)/g,
    // DCS / SOS / PM / APC: ESC P|X|^|_ ... (BEL | ST | end)
    /\u001b[PX^_][\s\S]*?(?:\u0007|\u001b\\|$)/g,
    // CSI: ESC [ parameters intermediates final
    /\u001b\[[0-?]*[ -/]*[@-~]/g,
    // 8-bit CSI (C1)
    /\u009b[0-?]*[ -/]*[@-~]/g,
    // Any other ESC-introduced escape (two-byte forms)
    /\u001b[\s\S]/g
];

// C0 (0x00-0x1f) minus tab and newline, C1 (0x80-0x9f), DEL.
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

/**
 * Make untrusted text safe to print.
 *
 * @param {*} value - anything; non-strings are String()-ed (null/undefined -> '')
 * @param {object} [opts] - { maxLength }
 * @returns {string} text with escape sequences and control characters removed
 */
function sanitize(value, opts = {}) {
    if (value === null || value === undefined) return '';
    let text = typeof value === 'string' ? value : String(value);
    for (const re of SEQUENCES) text = text.replace(re, '');
    // \r is the line-overwrite primitive: keep CRLF as a newline, drop the rest.
    text = text.replace(/\r\n/g, '\n').replace(/\r/g, '');
    text = text.replace(CONTROL, '');
    const max = Number.isFinite(opts.maxLength) && opts.maxLength > 0 ? opts.maxLength : 0;
    if (max && text.length > max) text = text.slice(0, max) + '\u2026';
    return text;
}

/** True when the value carries an escape sequence or a bare CR. */
function isUnsafe(value) {
    if (typeof value !== 'string') return false;
    return /\u001b|\u009b/.test(value) || /\r(?!\n)/.test(value) || CONTROL.test(value);
}

let _warnedRaw = false;

/**
 * The print-site entry point: sanitise unless the operator asked for `--raw`.
 *
 * `--raw` is an explicit, warned opt-out rather than a silent switch - the
 * operator who asks for it is told what they are now exposed to, once per
 * process, on stderr (never stdout: a --json payload must stay parseable).
 *
 * @param {*} value - untrusted text
 * @param {object} [opts] - { maxLength, argv }
 * @returns {string}
 */
function output(value, opts = {}) {
    const argv = Array.isArray(opts.argv) ? opts.argv : process.argv;
    if (argv.includes('--raw')) {
        if (!_warnedRaw) {
            _warnedRaw = true;
            process.stderr.write('[vant] --raw: printing untrusted text verbatim; terminal escape sequences are NOT stripped\n');
        }
        return value === null || value === undefined ? '' : String(value);
    }
    return sanitize(value, opts);
}

module.exports = { sanitize, isUnsafe, output };
