/**
 * Vant Theme (v0.8.6)
 * WITH EVENT EMISSIONS - theme rendering emits globally
 * Unified theming for CLI, MCP, and runtime surfaces
 *
 * LAYER: Protected by sandbox/vaf in pipeline
 * - Sanitizes all output
 * - Context-aware themes
 * - Future: dark/light, custom skins
 */

// ==================== EVENT SYSTEM ====================
let _event = null;
function _emit(event, data) {
    if (!_event) {
        try { _event = require('./event'); } catch (e) { return; }
    }
    if (_event && _event.emit) {
        _event.emit(event, data);
    }
}

// ==================== COLOR LAYER (ANSI face, zero-dependency) ====================
// chalk 5/6 are ESM-only majors and this runtime is CommonJS on engines
// node >= 18 — require()ing an ESM-only package is a hard MODULE_NOT_FOUND,
// so the runtime does NOT depend on chalk at all any more. The face below
// reproduces the ONLY chalk API surface this module ever used (green, red,
// yellow, blue, cyan, gray, white, dim, bold + chaining like
// chalk.cyan.bold(s) + a callable base) with raw SGR codes, gated the same
// way chalk gates color: NO_COLOR / CI / TERM=dumb or a non-TTY stdout
// falls back to the plain string. The public `chalk` export keeps the same
// shape (call + named functions + `.level`) so bin/theme.js reporting and
// downstream consumers stay untouched; the old "chalk missing" noop path
// is gone because there is no dependency to miss.
const COLOR_CODES = {
    green: 32, red: 31, yellow: 33, blue: 34, cyan: 36,
    gray: 90, white: 37, dim: 2, bold: 1, italic: 3, underline: 4, inverse: 7
};

// returns the chalk-compatible SUPPORT GRADE, not a boolean:
// 0 = render plain, 1 = basic SGR face (this face emits basic SGR only),
// 2/3 = carried through from FORCE_COLOR for callers that branch on level.
// FORCE_COLOR keeps chalk's precedence: it overrides NO_COLOR / CI / TERM,
// and non-TTY stdout/off-list values render plain.
function _supportsColor() {
    const env = process.env || {};
    if (env.FORCE_COLOR !== undefined) {
        if (env.FORCE_COLOR === '0' || env.FORCE_COLOR === 'false') return 0;
        const n = parseInt(env.FORCE_COLOR, 10);
        if (Number.isFinite(n) && n >= 1 && n <= 3) return n;
        return 3;
    }
    const truthy = (v) => v !== undefined && v !== '' && v !== '0' && v !== 'false';
    if (truthy(env.NO_COLOR)) return 0;
    if (truthy(env.CI)) return 0;
    if (env.TERM === 'dumb') return 0;
    return process.stdout && process.stdout.isTTY ? 1 : 0;
}

const _grade = _supportsColor();
const _ansi = _grade > 0;

function _paint(codes, input) {
    const s = String(input == null ? '' : input);
    if (!_ansi || codes.length === 0) return s;
    return '\x1b[' + codes.join(';') + 'm' + s + '\x1b[0m';
}

function _chalkChain(codes) {
    function style(s) { return _paint(codes, s); }
    // chalk-compatible truth: 0 = plain, 1/2/3 = the support grade
    style.level = _grade;
    style.supportsColor = _ansi;
    for (const name of Object.keys(COLOR_CODES)) {
        Object.defineProperty(style, name, {
            enumerable: true,
            get() { return _chalkChain(codes.concat(COLOR_CODES[name])); }
        });
    }
    return style;
}

const chalk = _chalkChain([]);

// MCP Theme Standard - status constants
const STATUS_ICONS = {
    success: '✓',
    error: '✗',
    warning: '⚠',
    loading: '◌',
    info: 'ℹ'
};

const STATUS_COLORS = {
    success: '#22C55E',
    error: '#EF4444',
    warning: '#EAB308',
    loading: '#3B82F6',
    info: '#6B7280'
};

// Sanitize - strip dangerous chars
// Control characters to remove: all ASCII control chars except tab, LF, CR
const CONTROL_CHARS = '[\x00-\x08\x0B\x0C\x0E-\x1F]';

function sanitize(input) {
    if (!input) return '';
    let s;
    try {
        s = typeof input === 'string' ? input : String(input);
    } catch (e) {
        // sanitize is the OUTPUT layer every door renders through: an exotic
        // value (an object whose toString throws) must not crash a message
        // that was otherwise fine. Render nothing rather than throw.
        return '';
    }
    s = s.replace(new RegExp(CONTROL_CHARS, 'g'), '');
    if (s.length <= 10000) return s;
    // Codepoint-safe truncation: cutting at 10000 can land between the two
    // halves of a surrogate pair, leaving a lone surrogate in the output.
    let cut = 10000;
    const last = s.charCodeAt(cut - 1);
    if (last >= 0xd800 && last <= 0xdbff) cut -= 1;
    return s.slice(0, cut);
}

// Theme class
class Theme {
    constructor(options = {}) {
        this.mode = options.mode || 'cli';
        this.prefix = options.prefix || '[VANT]';
    }

    apply(text, style = 'default') {
        const s = sanitize(text);
        switch(style) {
            case 'success': return chalk.green(s);
            case 'error': return chalk.red(s);
            case 'warning': return chalk.yellow(s);
            case 'info': return chalk.blue(s);
            case 'primary': return chalk.cyan(s);
            case 'dim': return chalk.dim(s);
            case 'bold': return chalk.bold(s);
            default: return s;
        }
    }

    status(type, message) {
        const s = sanitize(message);
        switch(type) {
            case 'ok': return chalk.green('✓ ') + s;
            case 'fail': return chalk.red('✗ ') + s;
            case 'warn': return chalk.yellow('⚠ ') + s;
            case 'info': return chalk.blue('ℹ ') + s;
            default: return s;
        }
    }
}

function createTheme(mode) {
    return new Theme({ mode });
}

module.exports = {
    Theme,
    create: createTheme,
    default: new Theme({ mode: 'cli' }),

    // Brand
    vant: chalk.cyan.bold('VANT'),
    vantHeader: chalk.cyan.bold('[VANT]'),
    vantError: chalk.cyan.bold('[VANT ERROR]'),

    // Status icons
    ok: chalk.green('✓'),
    fail: chalk.red('✗'),
    warn: chalk.yellow('⚠'),
    info: chalk.blue('ℹ'),

    // Shorthand
    success: (text) => chalk.green(sanitize(text)),
    error: (text) => chalk.red(sanitize(text)),
    warning: (text) => chalk.yellow(sanitize(text)),
    info: (text) => chalk.blue(sanitize(text)),
    primary: (text) => chalk.cyan(sanitize(text)),
    dim: (text) => chalk.dim(sanitize(text)),
    bold: (text) => chalk.bold(sanitize(text)),

    status: {
        ok: (msg) => chalk.green('✓ ') + sanitize(msg),
        fail: (msg) => chalk.red('✗ ') + sanitize(msg),
        warn: (msg) => chalk.yellow('⚠ ') + sanitize(msg),
        info: (msg) => chalk.blue('ℹ ') + sanitize(msg),
    },

    // Sections
    section: (text) => chalk.bold.cyan(sanitize(text)),
    subsection: (text) => chalk.cyan(sanitize(text)),
    label: (text) => chalk.dim(sanitize(text)),
    value: (text) => chalk.white(sanitize(text)),

    chalk,
    sanitize,

    // MCP Theme Standard
    applyToMCP: (result, options = {}) => {
        // Both arguments are caller-supplied bags; `null` options used to
        // crash on `.status` halfway through decorating a result that was
        // perfectly renderable.
        const opts = options && typeof options === 'object' ? options : {};
        const base = result && typeof result === 'object' ? result : {};
        // Emit theme event
        _emit('theme:apply', { status: opts.status, timestamp: Date.now() });

        return {
            ...base,
            _theme: {
                status: opts.status || 'info',
                icon: opts.icon || STATUS_ICONS[opts.status] || 'ℹ',
                format: opts.format || 'text',
                color: opts.color || STATUS_COLORS[opts.status]
            }
        };
    },

    // MCP helpers
    mcp: {
        success: (result) => module.exports.applyToMCP(result, { status: 'success', icon: '✓', color: '#22C55E' }),
        error: (result, message) => module.exports.applyToMCP({ error: message, ...result }, { status: 'error', icon: '✗', color: '#EF4444' }),
        warn: (result, message) => module.exports.applyToMCP({ warning: message, ...result }, { status: 'warning', icon: '⚠', color: '#EAB308' }),
        loading: (result) => module.exports.applyToMCP(result, { status: 'loading', icon: '◌', color: '#3B82F6' }),
        info: (result) => module.exports.applyToMCP(result, { status: 'info', icon: 'ℹ', color: '#6B7280' }),
    },

    // Constants
    STATUS_ICONS,
    STATUS_COLORS,

    // Multibrain
    getBrainThemeConfig,
    setBrainThemeConfig,
    getStackThemeConfigs
};

// ==================== MULTIBRAIN SUPPORT ====================

const _brainThemeConfigs = Object.create(null);

function getBrainThemeConfig() {
    const brain = require('./brain');
    const brainName = brain.getCurrentBrain();
    return Object.prototype.hasOwnProperty.call(_brainThemeConfigs, brainName)
        ? _brainThemeConfigs[brainName]
        : { mode: 'default' };
}

function setBrainThemeConfig(config) {
    const brain = require('./brain');
    const brainName = brain.getCurrentBrain();
    _brainThemeConfigs[brainName] = config;
    return true;
}

function getStackThemeConfigs() {
    const brain = require('./brain');
    const stack = brain.getStack();
    const results = { source: 'stack', brains: stack, byBrain: {} };

    for (const brainName of stack) {
        try {
            // Read each member in its own active context: pushBrain() is a
            // no-op for a name already on the stack.
            results.byBrain[brainName] = typeof brain.withActiveBrain === 'function'
                ? brain.withActiveBrain(brainName, () => getBrainThemeConfig())
                : getBrainThemeConfig();
        } catch (e) {
            results.byBrain[brainName] = { error: e.message };
        }
    }
    return results;
}

// Self-test
if (require.main === module) {
    const t = module.exports;
    console.log('\n' + t.vantHeader);
    console.log(t.status.ok('theme loaded'));
    const mcp = t.create('mcp');
    console.log(mcp.apply('mcp mode', 'success'));
}
