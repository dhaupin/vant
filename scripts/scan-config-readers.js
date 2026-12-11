#!/usr/bin/env node
'use strict';

/**
 * Declared-knob scan: a config key must have a READER.
 *
 * `lib/config.js` declares two surfaces an operator can set:
 *   - `ENV_REGISTRY` rows: an env var (`VANT_ESCROW_DEFAULT_BUDGET`) and its
 *     dotted key (`escrow.defaultBudget`);
 *   - `_DOMAIN_GETTERS`: a dotted key and the accessor that resolves it.
 *
 * A declaration with no reader is worse than a missing knob: it is a control
 * the operator believes they set. `VANT_ESCROW_DEFAULT_BUDGET` was declared
 * twice and read by nothing (`vant config get escrow.defaultBudget` answered 0
 * while every `new Escrow()` used 1000); `creditMode` was stored and never
 * consulted. Both were found by hand. This scan finds the next one.
 *
 *   node scripts/scan-config-readers.js                  # this tree, human output
 *   node scripts/scan-config-readers.js --json           # machine output
 *   node scripts/scan-config-readers.js --target <dir>   # another checkout
 *
 * Exit 1 when a declared key has no reader, 0 otherwise.
 *
 * READER, in order (all counted OUTSIDE lib/config.js, which is the declaring
 * module and would otherwise vouch for itself):
 *   env     `process.env.<ENV>` or `process.env['<ENV>']`
 *   key     the dotted key as a string literal (`get('server.port')`)
 *   getter  a call to a config.js ACCESSOR whose body names this knob
 *           (`config.webhookPort()`, `config.vectorPath()`) — derived from the
 *           source, so a new accessor needs no entry here
 *   path    an object-path read of the dotted key (`cfg.server.port`)
 *
 * An accessor that config.js defines but no other module calls is NOT a
 * reader: that shape (`escrowDefaultBudget()`) is the fake knob this scan is
 * for. Only a call outside lib/config.js counts.
 *
 * The allow-list is the only way to pass without a reader, and every entry
 * carries a REASON. A key added here without a real reason is the same lie in
 * a new place.
 */

const fs = require('fs');
const path = require('path');

// Source roots that can read a knob. `tests/` is deliberately absent: a pin
// that mentions a key does not consume it.
const SOURCE_ROOTS = ['lib', 'bin', 'scripts', 'web'];
const SOURCE_EXT = new Set(['.js', '.mjs', '.cjs']);
// Vendored code is upstream's: it does not consume vant's config surface.
const SKIP_DIR = /(^|\/)(node_modules|dist|build|_site|\.git|vendor)(\/|$)/;

/**
 * Declared knobs that have no reader OUTSIDE lib/config.js on purpose. Every
 * entry carries a REASON; `gap: true` marks a knob that really is dead, so the
 * reason is a record and a warning, not a blessing.
 *
 * Keep this list short, and never add a key here because wiring it is awkward.
 */
const ALLOW_LIST = [
    {
        keys: [
            'recursion.maxDepth', 'recursion.emit', 'recursion.publish', 'recursion.delegate',
            'recursion.search', 'recursion.sync', 'recursion.island', 'recursion.compute',
            'recursion.brain', 'recursion.mcp', 'event.maxEmitDepth', 'agents.maxDelegateDepth'
        ],
        reason: 'forwarded: config.load() pushes the section into lib/recursion.js setLimits(), ' +
            'and getMaxDepth() reads it from there. The consumer is a module, not a call in config.js'
    },
    {
        keys: ['config.path'],
        reason: 'the declaring module is the consumer of record: lib/config.js load() reads VANT_CONFIG ' +
            'to choose the file it parses, so no other module can read it'
    },
    {
        keys: ['escrow.persistBudgets'],
        gap: true,
        reason: 'GAP: nothing passes the declared value to new Escrow(); lib/escrow.js defaults to true ' +
            'and lib/teams.js hardcodes false, so VANT_ESCROW_PERSIST changes nothing today'
    },
    {
        keys: ['test.mode'],
        gap: true,
        reason: 'GAP: config.isTest() reads VANT_TEST but no lib or bin module calls isTest(), so the ' +
            'knob gates nothing today'
    },
    {
        keys: ['msg.maxPublishDepth'],
        gap: true,
        reason: 'GAP: declared and read by config.load(), but no consumer names the depth; lib/msg.js ' +
            'bounds publish through its own depth guard instead'
    },
];

const allowMatches = (entry, row) => (entry.keys || []).includes(row.key) &&
    (!entry.envs || !row.env || entry.envs.includes(row.env));

function arg(name, dflt) {
    const i = process.argv.indexOf(name);
    return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : dflt;
}
const JSON_OUT = process.argv.includes('--json');
// The checkout this script ships in. The allow-list belongs to THAT tree; a
// `--target` scan of another checkout (or a test fixture) starts empty.
const VANT_ROOT = path.resolve(__dirname, '..');
const TARGET = path.resolve(arg('--target', VANT_ROOT));

function readText(file) {
    try { return fs.readFileSync(file, 'utf8'); } catch (_e) { return null; }
}

/** The text between `const NAME = [` and its closing `];` (nested rows are fine). */
function block(text, name) {
    const start = text.indexOf('const ' + name + ' = [');
    if (start === -1) return '';
    const from = text.indexOf('[', start);
    const end = text.indexOf('\n];', from);
    return end === -1 ? text.slice(from) : text.slice(from, end);
}

/**
 * Derive the declared surface from the real source. Never from a copy: a copy
 * drifts, and a scan of a stale copy blesses a knob nobody declares.
 */
function declarations(configText) {
    const rows = [];
    const envBlock = block(configText, 'ENV_REGISTRY');
    const rowRe = /\{\s*env:\s*'([A-Z0-9_]+)',\s*key:\s*'([^']+)'/g;
    let m;
    while ((m = rowRe.exec(envBlock)) !== null) {
        rows.push({ env: m[1], key: m[2], source: 'ENV_REGISTRY' });
    }
    // The accessor map: a dotted key and the function that resolves it.
    const getterBlock = block(configText, '_DOMAIN_GETTERS');
    const getterRe = /'([\w.]+)'\s*:\s*\(\)\s*=>\s*([A-Za-z_$][\w$]*)\s*\(/g;
    while ((m = getterRe.exec(getterBlock)) !== null) {
        const seen = rows.find((r) => r.key === m[1]);
        if (seen) seen.getter = m[2];
        else rows.push({ env: null, key: m[1], getter: m[2], source: '_DOMAIN_GETTERS' });
    }
    return rows;
}

/** Every reader-capable source file, as {rel, text}. lib/config.js is excluded. */
function readerFiles(configAbs, root) {
    const files = [];
    const walk = (dir) => {
        let entries;
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_e) { return; }
        for (const e of entries) {
            const abs = path.join(dir, e.name);
            const rel = path.relative(root, abs).split(path.sep).join('/');
            if (SKIP_DIR.test(rel)) continue;
            if (e.isDirectory()) { walk(abs); continue; }
            if (!SOURCE_EXT.has(path.extname(e.name).toLowerCase())) continue;
            if (abs === configAbs) continue;
            // This scanner names every key it reports on (and its allow-list
            // quotes them), so it would vouch for all of them. A scan is not a
            // reader.
            if (abs === path.resolve(__filename)) continue;
            const text = readText(abs);
            if (text !== null) files.push({ rel, text });
        }
    };
    for (const name of SOURCE_ROOTS) walk(path.join(root, name));
    return files;
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Top-level functions in lib/config.js, with their bodies. The body ends at the
 * first closing brace in column 0; using the next top-level `function` instead
 * would swallow the module tables that sit between accessors (ENV_REGISTRY).
 */
function configFunctions(configText) {
    const fns = [];
    const fnRe = /^function\s+([A-Za-z_$][\w$]*)\s*\(/gm;
    let m;
    while ((m = fnRe.exec(configText)) !== null) {
        const open = configText.indexOf('{', m.index);
        const openLineEnd = configText.indexOf('\n', open);
        const closeLine = configText.indexOf('\n}', open);
        // A ONE-LINE accessor (`function healthPort() { return ...; }`) ends on
        // its own line. Falling through to the next `\n}` would swallow every
        // comment and table up to the following function, which then reads as a
        // many-knob spread and stops counting as an accessor.
        const oneLine = open !== -1 && openLineEnd !== -1 && configText.slice(open, openLineEnd).includes('}');
        const end = oneLine ? openLineEnd : (closeLine === -1 ? configText.length : closeLine);
        fns.push({ name: m[1], body: configText.slice(m.index, end) });
    }
    return fns;
}

// An accessor may name the knob as a STRING (`get('server.port')`) or as a
// property (`process.env.VANT_SERVER_PORT`), so the needle is unquoted. A
// quoted-only test missed every accessor that reads the env var directly
// (`webhookCorsOrigins()`), and read as a dead knob.
const mentions = (body, row) => [row.env, row.key, row.getter].filter(Boolean)
    .some((n) => body.includes(n));

/**
 * Generic hub functions: they name many knobs because they build or store the
 * WHOLE config object. Counting one as a reader for every key it touches would
 * bless a declared knob that nothing consumes - the exact fake knob this scan
 * exists to find (#551: `VANT_ESCROW_DEFAULT_BUDGET` lived in `load()` and was
 * read by no consumer). A per-knob accessor (`syncOpTimeoutMs()`), even one
 * that dials three timeouts, is not a hub and counts.
 */
const HUB = new Set([
    'load', 'get', 'has', 'getAll', 'set', 'setConfig', 'setFlag', 'getFlag',
    'loadBrainConfig', 'listEnvConfig', 'envRegistry', 'unknownEnvVars',
    '_brainConfigValue', '_domainGetterValue', '_envValue', 'defaults', 'all'
]);

function accessorsFor(row, fns, rows, counts) {
    return fns
        .filter((f, i) => {
            if (HUB.has(f.name)) return false;
            if (counts[i] === undefined) counts[i] = rows.filter((r) => mentions(f.body, r)).length;
            // A function that names more than eight knobs is a spread, not an
            // accessor (a safety net under the hub list).
            return mentions(f.body, row) && counts[i] <= 8;
        })
        .map((f) => f.name);
}

function readersFor(row, files, fns, rows, counts) {
    const readers = [];
    const envRe = row.env
        ? new RegExp('process\\.env\\.' + escapeRe(row.env) + '\\b|process\\.env\\[\\s*[\'"`]' + escapeRe(row.env) + '[\'"`]\\s*\\]')
        : null;
    const keyRe = new RegExp('[\'"`]' + escapeRe(row.key) + '[\'"`]');
    const pathRe = new RegExp('\\.' + escapeRe(row.key) + '\\b');
    const accessors = accessorsFor(row, fns, rows, counts);
    // `config.vectorPath()` is a member call, so a leading `.` must match. The
    // exclusion is only `$` (`foo$vectorPath(` is not a call) and word chars.
    const accessorRes = accessors.map((name) => ({ name, re: new RegExp('(^|[^\\w$])' + escapeRe(name) + '\\s*\\(') }));
    for (const f of files) {
        if (envRe && envRe.test(f.text)) { readers.push({ rel: f.rel, how: 'env:' + row.env }); continue; }
        if (keyRe.test(f.text)) { readers.push({ rel: f.rel, how: 'key:' + row.key }); continue; }
        if (pathRe.test(f.text)) { readers.push({ rel: f.rel, how: 'path:.' + row.key }); continue; }
        const hit = accessorRes.find((a) => a.re.test(f.text));
        if (hit) readers.push({ rel: f.rel, how: 'accessor:' + hit.name + '()' });
    }
    return { readers, accessors };
}

function scan(options = {}) {
    const target = path.resolve(options.target || TARGET);
    const configAbs = path.join(target, 'lib', 'config.js');
    const configText = readText(configAbs);
    if (configText === null) {
        return {
            ok: false,
            target,
            fatal: 'lib/config.js not found — the scan cannot derive the declared surface',
            counts: { declared: 0, read: 0, allowed: 0, unread: 0 },
            findings: [{ id: 'no-config', key: null, env: null, file: 'lib/config.js', detail: 'no declarations to scan' }]
        };
    }
    const rows = declarations(configText);
    const files = readerFiles(configAbs, target);
    const fns = configFunctions(configText);
    const counts = [];
    // The allow-list documents VANT's tree. A `--target` scan of another checkout
    // (or a test fixture) starts empty: vant's reasons say nothing about it, and
    // every entry would read as stale.
    const allow = options.allowList || (target === VANT_ROOT ? ALLOW_LIST : []);
    const findings = [];
    const gaps = [];
    let read = 0;
    let allowed = 0;
    for (const row of rows) {
        const { readers, accessors } = readersFor(row, files, fns, rows, counts);
        if (readers.length) { read++; continue; }
        const pass = allow.find((a) => allowMatches(a, row));
        if (pass) {
            allowed++;
            if (pass.gap) gaps.push({ key: row.key, env: row.env, detail: pass.reason });
            continue;
        }
        findings.push({
            id: 'no-reader',
            key: row.key,
            env: row.env,
            declaredIn: row.source,
            detail: (row.env ? row.env + ' / ' : '') + row.key +
                ' is declared but nothing outside lib/config.js reads it' +
                (accessors.length
                    ? ' (' + (accessors.length > 1 ? 'accessors ' : 'accessor ') + accessors.map((a) => a + '()').join(', ') +
                      (accessors.length > 1 ? ' have' : ' has') + ' no caller)'
                    : ' (no env read, no dotted-key literal, no accessor)')
        });
    }
    // A stale allow-list is the same lie in a new place: an entry that matches
    // no declared key, or that carries no reason, is a finding of its own.
    for (const entry of allow) {
        const keys = entry.keys || [];
        const stale = !rows.some((r) => allowMatches(entry, r));
        if (stale) findings.push({ id: 'stale-allow', key: keys.join(', '), env: null, detail: 'allow-list entry matches no declared key (delete it)' });
        if (!entry.reason || entry.reason.length < 20) findings.push({ id: 'allow-unreasoned', key: keys.join(', '), env: null, detail: 'allow-list entry carries no real reason' });
    }
    return {
        ok: findings.length === 0,
        target,
        counts: { declared: rows.length, read, allowed, unread: findings.filter((f) => f.id === 'no-reader').length },
        gaps,
        findings
    };
}

const report = scan();

if (require.main !== module) {
    // Imported by tests/pins: export the surface, do not print or exit.
    module.exports = { scan, declarations, configFunctions, accessorsFor, readerFiles, readersFor, ALLOW_LIST, TARGET };
} else if (JSON_OUT) {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
} else {
    console.log('\n\ud83d\udd11 config-reader scan: ' + report.target + '\n');
    if (report.fatal) console.log('  \u2717 ' + report.fatal);
    if (!report.findings.length) console.log('  clean \u2014 every declared knob has a reader');
    for (const f of report.findings) {
        console.log('  \u2717 ' + (f.env ? f.env + ' / ' : '') + (f.key || '?') + ' \u2014 ' + f.detail);
    }
    // A recorded gap stays VISIBLE in CI output. Silence is how a fake control
    // survives, so an allow-listed dead knob is a warning line, not a pass.
    for (const g of report.gaps || []) {
        console.log('  ! ' + (g.env ? g.env + ' / ' : '') + g.key + ' \u2014 ' + g.detail);
    }
    console.log('\n  ' + report.counts.declared + ' declared, ' + report.counts.read + ' read, ' +
        report.counts.allowed + ' allow-listed, ' + report.counts.unread + ' unread\n');
}

if (require.main === module) process.exit(report.ok ? 0 : 1);
