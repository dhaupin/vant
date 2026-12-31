'use strict';
/**
 * (T1281-VANT-X80ZQ) A BUSY PORT IS A REFUSAL, NOT A SHRUG.
 *
 * `vant mcp` and `vant headless` used to answer a taken port differently and
 * both dishonestly: the MCP door exited 1 with the raw Node error
 * (`listen EADDRINUSE: address already in use 127.0.0.1:3457`), which names no
 * knob and no next step, and `vant headless` SWALLOWED the bind error inside
 * `startFull`, printed "Headless pod up" and kept running with no door. The
 * operator believed a pod was serving.
 *
 * The posture now: never kill anything, never hop to another port, exit
 * non-zero with one typed sentence naming
 *   - the port,
 *   - the knob that sets it,
 *   - the one command that shows what holds it (`vant network port <n>`).
 *
 * `vant network port <n>` is the vant-native answer: it binds, and on a
 * conflict it names the holder from `ss` when the platform has it. A refusal
 * must name a hatch the operator can actually pull (round 85's law).
 */

const { VantError, CODES } = require('./error');

const FACES = Object.freeze({
    mcp: { label: 'MCP door', knob: 'VANT_MCP_PORT', flag: '--port' },
    api: { label: 'REST listener', knob: 'VANT_SERVER_PORT', flag: '--api-port' }
});

/** The ONE command that shows what holds a port. */
function holderCommand(port) {
    return 'vant network port ' + port;
}

/** A bind failure, as opposed to a start failure that happens to have a port. */
function isBindError(e) {
    return !!e && (e.code === 'EADDRINUSE' || e.code === 'EACCES' || e.code === 'EADDRNOTAVAIL');
}

/**
 * The guidance clause, spelled ONCE. The refusal builds its sentence from it and
 * `bin/mcp.js` interpolates it into the `--port` help item, so the help cannot
 * drift from what the door says (the alternative - a second copy in the help
 * text - is exactly the drift `tests/mcp-port-in-use.test.js` P6 refuses).
 *
 * @param {'mcp'|'api'} face
 * @param {number|string} port - the port, or a placeholder such as '<n>'
 * @returns {string}
 */
function clause(face, port, opts = {}) {
    const f = FACES[face] || FACES.mcp;
    const text = 'set ' + f.knob + (f.flag ? ' (or ' + f.flag + ')' : '') + ' to a free port, or run `'
        + holderCommand(port) + '` to see what holds it';
    if (!opts.indent) return text;
    // The help prints it wrapped to its own column; the refusal prints the same
    // words inline. The wrap is layout, the words are still spelled here.
    const width = opts.width || 78;
    const lines = [];
    let line = '';
    // A backticked command is one token: wrapping inside it would split the
    // command a reader is meant to copy.
    for (const word of text.match(/`[^`]+`|\S+/g) || []) {
        if (line && (opts.indent + line + ' ' + word).length > width) {
            lines.push(line);
            line = word;
        } else {
            line = line ? line + ' ' + word : word;
        }
    }
    if (line) lines.push(line);
    return lines.join('\n' + opts.indent);
}

/**
 * The typed refusal for a port that could not be bound.
 *
 * @param {'mcp'|'api'} face
 * @param {number} port
 * @param {{code?:string, message?:string}} cause
 * @param {string} [bind]
 * @returns {VantError}
 */
function refusal(face, port, cause, bind) {
    const f = FACES[face] || { label: face, knob: 'the port knob', flag: '' };
    const code = cause && cause.code;
    const why = code === 'EADDRINUSE'
        ? 'is already in use'
        : code === 'EACCES'
            ? 'needs privilege (ports below 1024 belong to root)'
            : 'could not be bound (' + (code || 'unknown error') + ')';
    const where = bind ? ' on ' + bind : '';
    const message = 'port ' + port + ' (' + f.label + where + ') ' + why
        + ': ' + clause(face, port) + '. Nothing was killed and nothing moved.';
    return new VantError(message, {
        code: CODES.PORT_IN_USE,
        details: {
            port,
            face,
            bind: bind || null,
            knob: f.knob,
            flag: f.flag || null,
            holderCommand: holderCommand(port),
            causeCode: code || null
        }
    });
}

module.exports = { FACES, holderCommand, isBindError, clause, refusal };
