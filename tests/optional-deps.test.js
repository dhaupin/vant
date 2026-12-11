#!/usr/bin/env node
/**
 * Optional-dependency pins - an absent package is a REFUSAL, not a crash
 * (vant#647, lane packaging).
 *
 * Three packages are in `lib/` but not in `dependencies`: `@xenova/transformers`
 * (the local embedder), `express` (the older health door) and `memstruct` (the
 * dev-only family validator). npm does not install `dependencies` for a
 * consumer, and it never installs a devDependency, so each of those requires
 * runs on an install where the package is ABSENT. The law this suite grades:
 *
 *   O1  the census is DERIVED from the tree (lib/, bin/, index.js), never a
 *       copied list: a bare require of a package that is neither a Node builtin
 *       nor a runtime `dependencies` entry is a candidate. Comments and string
 *       literals are masked out first - `bin/horcrux.js:200` and `index.js:82`
 *       both print the word `require(...)` inside text, and flagging them was
 *       the census's own first false positive.
 *   O2  every candidate is named in the ALLOW table with a reason, and an entry
 *       that no longer matches a site fails as stale. A new bare require of a
 *       package we do not ship fails here, which is the point: adding one is a
 *       decision, not a surprise.
 *   O3  with the packages MASKED (a `Module._load` hook throws MODULE_NOT_FOUND,
 *       exactly what a consumer's install does), the public path answers:
 *       `isAvailable()` false, a typed `CONFIG_MISSING` refusal that names the
 *       package, a typed `HEALTH_EXPRESS_UNAVAILABLE` refusal, or the documented
 *       structural fallback. No bare `MODULE_NOT_FOUND` escapes to the caller.
 *   O4  a module that WOULD leak a bare MODULE_NOT_FOUND fails the pin - proved
 *       against a fixture whose require is unguarded (in-memory, not on disk).
 *
 * Run: node tests/optional-deps.test.js
 * Exit: 0 = every pin held, 1 = at least one lied.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const RUNTIME = new Set(Object.keys(PKG.dependencies || {}));
const BUILTINS = new Set(require('module').builtinModules);

let pass = 0;
let fail = 0;
const failures = [];

function test(name, fn) {
    try {
        fn();
        pass++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        fail++;
        failures.push(name + ': ' + e.message);
        console.log('  \u2717 ' + name + ': ' + e.message);
    }
}

const assert = (cond, msg) => { if (!cond) throw new Error(msg); };

// ---------------------------------------------------------------------------
// O1 - the census
// ---------------------------------------------------------------------------

/**
 * Blank out string literals and comments, keeping the SAME length and the line
 * structure, so a regex can run over real code only. The real tree has two
 * `require(` occurrences that are DISPLAY TEXT (`bin/horcrux.js:200` prints an
 * instruction, `index.js:82` is a doc comment); a census that cannot tell code
 * from prose reports them forever and teaches the reader to ignore it.
 */
function maskLiterals(src) {
    let out = '';
    let quote = null;
    for (let i = 0; i < src.length; i++) {
        const c = src[i];
        if (quote) {
            if (c === '\\') { out += '  '; i++; continue; }
            if (c === quote) { quote = null; out += ' '; continue; }
            out += (c === '\n' ? '\n' : ' ');
            continue;
        }
        if (c === '"' || c === "'" || c === '`') { quote = c; out += ' '; continue; }
        if (c === '/' && src[i + 1] === '/') {
            while (i < src.length && src[i] !== '\n') { out += ' '; i++; }
            if (i < src.length) out += '\n';
            continue;
        }
        if (c === '/' && src[i + 1] === '*') {
            out += '  ';
            i += 2;
            while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) { out += (src[i] === '\n' ? '\n' : ' '); i++; }
            i++;
            out += ' ';
            continue;
        }
        out += c;
    }
    return out;
}

/** Pure: given { relPath: source }, return every bare non-builtin, non-shipped require. */
function census(sources) {
    const found = [];
    for (const [rel, src] of Object.entries(sources)) {
        const masked = maskLiterals(src);
        const lines = masked.split('\n');
        // the require ARGUMENT is a string, so read the name from the ORIGINAL
        // line at the same offset the masked line proves is code.
        const orig = src.split('\n');
        lines.forEach((line, i) => {
            const re = /require\s*\(/g;
            let m;
            while ((m = re.exec(line))) {
                const after = orig[i].slice(m.index).match(/^require\s*\(\s*(['"])([^'"]+)\1/);
                if (!after) continue;
                const name = after[2];
                if (name.startsWith('.') || name.startsWith('/')) continue;
                if (name.startsWith('node:')) continue;
                if (BUILTINS.has(name)) continue;
                if (RUNTIME.has(name)) continue;
                found.push({ file: rel, line: i + 1, name });
            }
        });
    }
    return found;
}

function treeSources() {
    const sources = {};
    const walk = (dir) => {
        for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
            const rel = path.posix.join(dir, e.name);
            if (e.isDirectory()) { if (e.name !== 'vendor' && e.name !== 'node_modules') walk(rel); continue; }
            if (e.name.endsWith('.js')) sources[rel] = fs.readFileSync(path.join(ROOT, rel), 'utf8');
        }
    };
    walk('lib');
    walk('bin');
    sources['index.js'] = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8');
    return sources;
}

/**
 * Every optional require the tree is allowed to make, each with the reason its
 * absence is SAFE. The key is `file#package`; `back` is the property O3 grades.
 */
const ALLOW = {
    'lib/embedders/local.js#@xenova/transformers': {
        why: 'lazy embed provider: isAvailable() answers false and the pipeline load throws CONFIG_MISSING naming the package, so `npm i @xenova/transformers` is the fix and the caller gets a code',
        back: 'typed',
    },
    'lib/health.js#express': {
        why: 'the express health door is optional: start() refuses HEALTH_EXPRESS_UNAVAILABLE and points at lib/server.js GET /health?deep=1, which is the shared verdict',
        back: 'typed',
    },
    'lib/adapters/memstruct.js#memstruct': {
        why: 'dev-only family validator: sync() and lint() fall back to _structuralMerge/_structuralLint, so an install without the dev tree still merges and lints',
        back: 'fallback',
    },
};

test('O1 the optional surface is derived from the tree, comments and strings excluded', () => {
    const found = census(treeSources());
    assert(found.length > 0, 'the census found nothing at all - the mask or the walk is broken');
    const unexpected = found.filter((h) => !ALLOW[h.file + '#' + h.name]);
    assert(unexpected.length === 0, 'a bare require of a package we do not ship: '
        + unexpected.map((h) => h.file + ':' + h.line + ' ' + h.name).join(', '));
    const names = [...new Set(found.map((h) => h.name))].sort();
    assert(names.join(',') === '@xenova/transformers,express,memstruct',
        'the derived set changed: ' + names.join(','));
    assert(!found.some((h) => h.file === 'bin/horcrux.js'), 'a display string was read as a require');
    assert(!found.some((h) => h.file === 'index.js'), 'a doc comment was read as a require');
});

test('O2 every allowance names a real site, with a reason, and none is stale', () => {
    const found = census(treeSources());
    const keys = new Set(found.map((h) => h.file + '#' + h.name));
    for (const [key, row] of Object.entries(ALLOW)) {
        assert(row.why && row.why.length >= 40, key + ': the reason is too thin to review');
        assert(row.back === 'typed' || row.back === 'fallback', key + ': back must be typed|fallback');
        assert(keys.has(key), key + ': allowed but no longer present - delete the row');
    }
    for (const key of keys) assert(ALLOW[key], key + ' has no allowance row');
});

test('O2b a new unguarded require fails the census and names file:line', () => {
    const fixture = {
        'lib/embedders/local.js': fs.readFileSync(path.join(ROOT, 'lib/embedders/local.js'), 'utf8'),
        'lib/ghost.js': "function go() {\n    const g = require('ghost-pkg');\n    return g;\n}\n",
    };
    const found = census(fixture);
    const ghost = found.filter((h) => h.name === 'ghost-pkg');
    assert(ghost.length === 1, 'the census missed the fixture: ' + JSON.stringify(found));
    assert(ghost[0].line === 2, 'the census reported the wrong line: ' + ghost[0].line);
    assert(!ALLOW['lib/ghost.js#ghost-pkg'], 'the fixture must not be allowed');
});

test('O2c the mask keeps a string require and a comment require out of the census', () => {
    const fixture = {
        'lib/quiet.js': [
            "console.log(\"   const { x } = require('ghost-pkg');\");",
            "// require('ghost-pkg') in a comment",
            "/* require('ghost-pkg') in a block */",
            "const real = require('ghost-pkg');",
        ].join('\n'),
    };
    const found = census(fixture);
    assert(found.length === 1, 'expected exactly the code require, got ' + JSON.stringify(found));
    assert(found[0].line === 4, 'the code require is line 4, got ' + found[0].line);
});

// ---------------------------------------------------------------------------
// O3 - the absence path, with the packages masked
// ---------------------------------------------------------------------------

const MASKED = ['@xenova/transformers', 'express', 'memstruct'];

const CHILD = `
'use strict';
const Module = require('module');
const MASKED = ${JSON.stringify(MASKED)};
const origLoad = Module._load;
Module._load = function load(request, parent, isMain) {
    if (MASKED.indexOf(request) !== -1) {
        const err = new Error("Cannot find module '" + request + "'");
        err.code = 'MODULE_NOT_FOUND';
        throw err;
    }
    return origLoad.call(this, request, parent, isMain);
};
const out = { masked: MASKED, cases: {} };
const note = (name, fn) => {
    try { out.cases[name] = { ok: true, value: fn() }; }
    catch (e) { out.cases[name] = { ok: false, code: e && e.code, name: e && e.name, message: e && e.message }; }
};
const noteAsync = async (name, fn) => {
    try { out.cases[name] = { ok: true, value: await fn() }; }
    catch (e) { out.cases[name] = { ok: false, code: e && e.code, name: e && e.name, message: e && e.message }; }
};
(async () => {
    const local = require('./lib/embedders/local.js');
    const emb = local.create({});
    note('local.isAvailable', () => emb.isAvailable());
    await noteAsync('local.pipeline', () => emb._loadPipeline());

    const health = require('./lib/health.js');
    // start(port, options) - the port is positional and validated BEFORE the
    // express lookup, so a valid port is what reaches the optional require.
    note('health.start', () => health.start(39117));

    const { MemstructAdapter } = require('./lib/adapters/memstruct.js');
    const adapter = new MemstructAdapter({});
    const a = { memstruct: 1, records: [{ id: 'a', v: 1, createdAt: 1 }] };
    const b = { memstruct: 1, records: [{ id: 'b', v: 2, createdAt: 2 }] };
    note('memstruct.sync', () => adapter.sync(a, b));
    note('memstruct.lint', () => adapter.lint(a));
    process.stdout.write('VANT_OPT<<' + JSON.stringify(out) + '>>END');
})().catch((e) => {
    process.stdout.write('VANT_OPT<<' + JSON.stringify({ fatal: String(e && e.message) }) + '>>END');
});
`;

function runMasked() {
    const raw = execFileSync(process.execPath, ['-e', CHILD], {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: 30000,
        env: { ...process.env, VANT_BRAIN: '', VANT_GATE_QUIET: '1' },
    });
    const m = raw.match(/VANT_OPT<<([\s\S]*?)>>END/);
    assert(m, 'the masked child printed no verdict: ' + raw.slice(0, 300));
    return JSON.parse(m[1]);
}

const child = runMasked();

test('O3 the masked packages are really absent (the hook fires)', () => {
    assert(child && child.masked, 'the child did not report its mask');
    for (const name of MASKED) assert(child.masked.includes(name), 'mask missing ' + name);
    assert(!child.fatal, 'the child died before reporting: ' + child.fatal);
});

test('O3a the local embedder answers false, then a typed refusal naming the package', () => {
    const avail = child.cases['local.isAvailable'];
    assert(avail && avail.ok, 'isAvailable threw: ' + JSON.stringify(avail));
    assert(avail.value === false, 'isAvailable answered ' + avail.value + ' with the package absent');
    const pipe = child.cases['local.pipeline'];
    assert(pipe && pipe.ok === false, 'the pipeline load did not refuse: ' + JSON.stringify(pipe));
    assert(pipe.name === 'VantError', 'the refusal is a bare ' + pipe.name + ', not a VantError');
    assert(pipe.code === 'CONFIG_MISSING', 'the refusal code is ' + pipe.code);
    assert(/@xenova\/transformers/.test(pipe.message || ''), 'the message does not name the package: ' + pipe.message);
});

test('O3b the express health door refuses typed and points at the shared door', () => {
    const start = child.cases['health.start'];
    assert(start && start.ok === false, 'health.start did not refuse: ' + JSON.stringify(start));
    assert(start.name === 'VantError', 'the refusal is a bare ' + start.name);
    assert(start.code === 'HEALTH_EXPRESS_UNAVAILABLE', 'the refusal code is ' + start.code);
    assert(/lib\/server\.js/.test(start.message || ''), 'the refusal names no alternative: ' + start.message);
});

test('O3c the memstruct adapter falls back to the structural merge and lint', () => {
    const sync = child.cases['memstruct.sync'];
    assert(sync && sync.ok, 'sync threw with the package absent: ' + JSON.stringify(sync));
    assert(sync.value && sync.value.memstruct === 1, 'the fallback did not answer a memstruct@1 store');
    const ids = (sync.value.records || []).map((r) => r.id).sort().join(',');
    assert(ids === 'a,b', 'the structural merge lost a record: ' + ids);
    const lint = child.cases['memstruct.lint'];
    assert(lint && lint.ok, 'lint threw with the package absent: ' + JSON.stringify(lint));
    assert(lint.value && lint.value.ok === true && Array.isArray(lint.value.violations),
        'the structural lint answered ' + JSON.stringify(lint.value));
});

test('O4 no absence path leaks a bare MODULE_NOT_FOUND to the caller', () => {
    // A BARE escape is a raw MODULE_NOT_FOUND, or a non-Vant error carrying the
    // engine text. A typed VantError MAY quote the engine message in its own
    // text - that is a refusal with a code, which is exactly what O3 asks for.
    const leaked = Object.entries(child.cases)
        .filter(([, v]) => v && v.ok === false
            && (v.code === 'MODULE_NOT_FOUND' || (v.name !== 'VantError' && /Cannot find module/i.test(v.message || ''))))
        .map(([name, v]) => name + ': ' + (v.code || v.name));
    assert(leaked.length === 0, 'a bare MODULE_NOT_FOUND escaped: ' + leaked.join(', '));
});

test('O4b discrimination: the same probe catches a module with no fallback', () => {
    const src = `
const Module = require('module');
const orig = Module._load;
Module._load = function (r, p, m) {
    if (r === 'ghost-pkg') { const e = new Error("Cannot find module 'ghost-pkg'"); e.code = 'MODULE_NOT_FOUND'; throw e; }
    return orig.call(this, r, p, m);
};
const g = require('ghost-pkg');
process.stdout.write(String(!!g));
`;
    let code = 0;
    let stderr = '';
    try {
        // stderr stays captured: this child is SUPPOSED to fail, so printing its
        // stack into a green run's output would look like a defect.
        execFileSync(process.execPath, ['-e', src], {
            cwd: ROOT, encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'pipe'],
        });
    } catch (e) {
        code = e.status;
        stderr = String(e.stderr || '');
    }
    assert(code !== 0, 'an unguarded require exited 0 under the mask');
    assert(/Cannot find module/.test(stderr), 'the unguarded require did not leak MODULE_NOT_FOUND: ' + stderr.slice(0, 160));
});

console.log('\n=== optional-dependency pins: ' + pass + ' passed, ' + fail + ' failed ===');
if (fail) {
    for (const f of failures) console.log('  - ' + f);
    process.exit(1);
}
