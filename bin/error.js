#!/usr/bin/env node
/**
 * Vant Error CLI
 * Error handling utilities
 *
 * Usage:
 *   vant error list                 # List error types
 *   vant error code <code>         # Get error info
 *   vant error explain <code>      # Explain an error code
 *   vant error stats                # Show error stats
 *   vant error recent               # Show recent errors
 */

const args = process.argv.slice(2);
const subcmd = args[0] || 'list';

const HELP = `
Vant Error CLI - Error handling

Usage:
  vant error list                   List error types
  vant error code <code>           Get error info
  vant error explain <code>        Explain an error code
  vant error stats                 Show error stats
  vant error recent                Show recent errors
`;

if (subcmd === '-h' || subcmd === '--help' || args.includes('--help') || args.includes('-h')) {
    console.log(HELP);
    process.exit(0);
}

const PROTOTYPE_KEYS = new Set([
    'constructor', 'toString', 'valueOf', 'hasOwnProperty', 'isPrototypeOf',
    'propertyIsEnumerable', 'toLocaleString', '__proto__'
]);

function _isFlag(token) {
    return typeof token === 'string' && token.length > 1 && token.startsWith('-');
}

function _failUsage(message, usage) {
    if (message) console.error(message);
    if (usage) console.error('Usage: ' + usage);
    console.error('Run: vant error --help');
    process.exit(2);
}

/** Resolve either a CODES key (MEMORY_CONFLICT) or its value (E_MEMORY_CONFLICT). */
function resolveCode(code, error) {
    const codes = (error && error.CODES) || {};
    if (Object.prototype.hasOwnProperty.call(codes, code)) return codes[code];
    return Object.values(codes).includes(code) ? code : undefined;
}

function getErrorDescription(code, error, codeVal) {
    // One catalogue lives in lib/error.js (EXPLANATIONS); do not keep a second map here.
    const explanations = error && error.EXPLANATIONS;
    if (explanations && Object.prototype.hasOwnProperty.call(explanations, code)) return explanations[code];
    if (explanations && codeVal && Object.prototype.hasOwnProperty.call(explanations, codeVal)) return explanations[codeVal];
    const door = error && error.DOOR_MESSAGES;
    if (door && Object.prototype.hasOwnProperty.call(door, code)) return door[code];
    if (door && codeVal && Object.prototype.hasOwnProperty.call(door, codeVal)) return door[codeVal];
    // Known codes without a specific sentence still get their status-class text.
    if (codeVal && error && typeof error.httpStatusFor === 'function') {
        const status = error.httpStatusFor({ code: codeVal });
        if (error.STATUS_MESSAGES && Object.prototype.hasOwnProperty.call(error.STATUS_MESSAGES, status)) {
            return error.STATUS_MESSAGES[status];
        }
    }
    return 'No description available';
}

function _noArgs(rest, usage) {
    const badFlag = rest.find(_isFlag);
    if (badFlag) _failUsage('Unknown option: ' + badFlag, usage);
    if (rest.length) _failUsage('Unexpected argument: ' + rest[0], usage);
}

function run() {
    const error = require('../lib/error');

    if (subcmd === 'list' || subcmd === 'ls' || subcmd === 'all') {
        _noArgs(args.slice(1), 'vant error list');
        console.log('Error Codes:');
        const codes = error.CODES;
        Object.entries(codes).forEach(([name, code]) => {
            console.log(`  ${name}: ${code}`);
        });
    } else if (subcmd === 'code' || subcmd === 'info') {
        const rest = args.slice(1);
        const badFlag = rest.find(_isFlag);
        if (badFlag) _failUsage('Unknown option: ' + badFlag, 'vant error code <code>');
        if (rest.length > 1) _failUsage('Unexpected argument: ' + rest[1], 'vant error code <code>');
        const code = rest[0];
        if (!code) _failUsage('Missing error code.', 'vant error code <code>');
        const knownCode = Object.prototype.hasOwnProperty.call(error.CODES, code) ? error.CODES[code] : undefined;
        if (knownCode) {
            console.log('Error info:', knownCode);
            console.log('Description:', getErrorDescription(code, error, knownCode));
            const status = typeof error.httpStatusFor === 'function' ? error.httpStatusFor({ code: knownCode }) : null;
            if (status) console.log('HTTP status:', status);
            return;
        }
        // Preserve the prototype-key answer the harden-cli-bins pin checks:
        // these are property names, not error codes, and never leak values.
        if (PROTOTYPE_KEYS.has(code)) {
            console.log('Error info: Unknown code');
            return;
        }
        console.error(`Unknown error code: ${code}`);
        console.error('Run "vant error list" to see known codes.');
        process.exit(2);
    } else if (subcmd === 'stats') {
        _noArgs(args.slice(1), 'vant error stats');
        const stats = error.getStats();
        console.log(JSON.stringify(stats, null, 2));
    } else if (subcmd === 'recent') {
        _noArgs(args.slice(1), 'vant error recent');
        const recent = error.getRecent(10);
        console.log('Recent errors:', recent);
    } else if (subcmd === 'explain' || subcmd === 'describe') {
        const rest = args.slice(1);
        const badFlag = rest.find(_isFlag);
        if (badFlag) _failUsage('Unknown option: ' + badFlag, 'vant error explain <code>');
        if (rest.length > 1) _failUsage('Unexpected argument: ' + rest[1], 'vant error explain <code>');
        const code = rest[0];
        if (!code) _failUsage('Missing error code.', 'vant error explain <code>');
        const codeVal = resolveCode(code, error);
        if (!codeVal) {
            // Preserve the prototype-key answer the harden-cli-bins pin checks:
            // these are property names, not error codes, and never leak values.
            if (PROTOTYPE_KEYS.has(code)) {
                console.log(`Error ${code}: Unknown - No description available`);
                return;
            }
            console.error(`Unknown error code: ${code}`);
            console.error('Run "vant error list" to see known codes.');
            process.exit(2);
        }
        console.log(`Error ${code}: ${codeVal} - ${getErrorDescription(code, error, codeVal)}`);
    } else {
        if (_isFlag(subcmd)) {
            _failUsage('Unknown option: ' + subcmd + '.');
        }
        console.error('Unknown error command:', subcmd);
        console.error('Run: vant error --help');
        console.log('Usage: vant error <list|code|explain|stats|recent>');
        process.exit(2);
    }
}

run();
