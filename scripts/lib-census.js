#!/usr/bin/env node
/**
 * lib-census — what is actually live in lib/.
 *
 * A grep cannot answer this. In this tree a module may be reached by six
 * different loaders, and a static-require scan misjudges every one of them:
 *
 *   1. static require        require('../foo'), including directory -> index.js
 *   2. computed path         require(path.join(ROOT, 'lib', 'foo'))
 *   3. name-based dynamic    require(`./connectors/${name}`)  (the plugin pattern)
 *   4. package script        a lib path named inside a package.json script
 *   5. routing table         a bin reached only through bin/vant.js's command map
 *   6. crashtest pack        loadAll(['lib/state/fold.js', ...]) inside packs/
 *
 * Tests are a consumer but not a runtime consumer; the difference between
 * LIVE and TEST-ONLY is the difference between a module and a zombie.
 *
 * Usage:
 *   node scripts/lib-census.js            # human table
 *   node scripts/lib-census.js --json     # machine rows
 *   node scripts/lib-census.js --gate     # exit 1 on ORPHAN (CI mode)
 *   node scripts/lib-census.js --module lib/state/cellstore.js
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const LIB = path.join(ROOT, 'lib');

const VERDICTS = ['LIVE', 'DYNAMIC', 'TEST-ONLY', 'ORPHAN'];

function walk(dir, ext, out) {
    out = out || [];
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return out; }
    for (const entry of entries) {
        if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full, ext, out);
        else if (full.endsWith(ext)) out.push(full);
    }
    return out;
}

function idOf(abs) {
    return path.relative(ROOT, abs).split(path.sep).join('/');
}

function isUnder(abs, dir) {
    return abs === dir || abs.startsWith(dir + path.sep);
}

function read(file) {
    try { return fs.readFileSync(file, 'utf8'); } catch (e) { return ''; }
}

function resolveSpec(fromFile, spec) {
    const base = path.resolve(path.dirname(fromFile), spec);
    const candidates = [base, base + '.js', base + '.json', path.join(base, 'index.js')];
    for (const candidate of candidates) {
        try { if (fs.statSync(candidate).isFile()) return candidate; } catch (e) { /* next */ }
    }
    return null;
}

function resolveLibId(spec) {
    const abs = path.resolve(ROOT, spec);
    for (const candidate of [abs, abs + '.js', path.join(abs, 'index.js')]) {
        try { if (fs.statSync(candidate).isFile() && isUnder(candidate, LIB)) return candidate; } catch (e) { /* next */ }
    }
    return null;
}

// Comments are not code: a path named in prose is a mention, not a loader.
// Regex literals are skipped so their quotes cannot be mistaken for strings
// (a `/['"]/` inside a file would otherwise swallow the rest of the line).
function stripComments(src) {
    let out = '';
    let i = 0;
    let prev = '';
    while (i < src.length) {
        const ch = src[i];
        const next = src[i + 1];
        if (ch === '/' && next === '/') {
            while (i < src.length && src[i] !== '\n') i++;
            continue;
        }
        if (ch === '/' && next === '*') {
            i += 2;
            while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i++;
            i += 2;
            continue;
        }
        if (ch === "'" || ch === '"' || ch === '`') {
            const quote = ch;
            out += ch;
            i++;
            while (i < src.length) {
                if (src[i] === '\\') { out += src[i] + (src[i + 1] || ''); i += 2; continue; }
                out += src[i];
                if (src[i] === quote) { i++; break; }
                i++;
            }
            prev = quote;
            continue;
        }
        if (ch === '/' && /[=(,:[!&|?{};+\-*%<>~^]/.test(prev)) {
            out += ch;
            i++;
            let inClass = false;
            while (i < src.length) {
                if (src[i] === '\\') { out += src[i] + (src[i + 1] || ''); i += 2; continue; }
                if (src[i] === '[') inClass = true;
                else if (src[i] === ']') inClass = false;
                else if (src[i] === '/' && !inClass) { out += src[i]; i++; break; }
                out += src[i];
                i++;
            }
            prev = '/';
            continue;
        }
        out += ch;
        if (!/\s/.test(ch)) prev = ch;
        i++;
    }
    return out;
}

const EDGE_CACHE = new Map();

// Every edge a source file declares, resolved where possible.
function edgesOf(file) {
    const src = stripComments(read(file));
    const statics = [];
    const dynamics = [];

    const staticRe = /require\(\s*(['"])(\.[^'"]*)\1\s*\)/g;
    let m;
    while ((m = staticRe.exec(src)) !== null) {
        const resolved = resolveSpec(file, m[2]);
        if (resolved) statics.push(resolved);
    }

    // path.join(ROOT, 'lib', 'a', 'b') - scripts, tests and child-script
    // templates all build lib paths this way.
    const joinRe = /path\.join\(\s*ROOT\s*,\s*'lib'((?:\s*,\s*'[^']+')+)\s*\)/g;
    while ((m = joinRe.exec(src)) !== null) {
        const segments = [];
        const segRe = /'([^']+)'/g;
        let seg;
        while ((seg = segRe.exec(m[1])) !== null) segments.push(seg[1]);
        const resolved = resolveLibId('lib/' + segments.join('/'));
        if (resolved) statics.push(resolved);
    }

    // require(`./dir/${name}`) and require('./dir/' + name): the whole directory
    const tplRe = /require\(\s*`(\.\/[^`$]*)\$\{/g;
    while ((m = tplRe.exec(src)) !== null) dynamics.push(path.resolve(path.dirname(file), m[1]));
    const catRe = /require\(\s*'(\.\/[^']*\/)'\s*\+/g;
    while ((m = catRe.exec(src)) !== null) dynamics.push(path.resolve(path.dirname(file), m[1]));

    // Directory constants: const ADAPTER_DIR = 'lib/adapters' used inside a
    // computed require (vector-modes builds every lane this way).
    const dirConsts = new Map();
    const constRe = /const\s+([A-Z][A-Z0-9_]*)\s*=\s*'(lib\/[^']+)'/g;
    while ((m = constRe.exec(src)) !== null) dirConsts.set(m[1], m[2]);
    // A file that both names a lib directory and performs a variable-path
    // require is a loader factory for that directory. When the file carries a
    // lane table (`adapter: 'mycelium'`), only the named lanes are reachable;
    // otherwise the whole directory is.
    if (dirConsts.size > 0) {
        const varRequire = /require\(\s*(?:['"][^'"]*['"]\s*\+|[A-Za-z_$])/.test(src);
        if (varRequire) {
            const named = [];
            const nameRe = /\b(?:connector|adapter)\s*:\s*'([a-z0-9_.-]+)'/g;
            while ((m = nameRe.exec(src)) !== null) named.push(m[1]);
            let resolvedAny = false;
            for (const dir of dirConsts.values()) {
                for (const name of named) {
                    const target = path.join(ROOT, dir, name + '.js');
                    if (fs.existsSync(target)) { statics.push(target); resolvedAny = true; }
                }
            }
            if (!resolvedAny) {
                for (const dir of dirConsts.values()) dynamics.push(path.resolve(ROOT, dir));
            }
        }
    }

    // Local lazy-require helpers: _lazyRequire('./trust').
    const lazyRe = /\b\w*[Ll]azyRequire\(\s*(['"])(\.[^'"]+)\1\s*\)/g;
    while ((m = lazyRe.exec(src)) !== null) {
        const resolved = resolveSpec(file, m[2]);
        if (resolved) statics.push(resolved);
    }

    // Registry tables: { module: './trust' } consumed by require(entry.module).
    if (/require\(\s*[A-Za-z_$][\w$.]*\s*\)/.test(src)) {
        const tableRe = /\b(?:module|path|file|mod)\s*:\s*'(\.[^']+)'/g;
        while ((m = tableRe.exec(src)) !== null) {
            const resolved = resolveSpec(file, m[1]);
            if (resolved) statics.push(resolved);
        }
    }

    return { statics, dynamics };
}

// lib paths named inside package.json scripts (loader class 4).
function packageScriptSeeds() {
    let pkg;
    try { pkg = JSON.parse(read(path.join(ROOT, 'package.json'))); } catch (e) { return []; }
    const seeds = [];
    for (const value of Object.values(pkg.scripts || {})) {
        const re = /(?:^|[^A-Za-z0-9_./-])(lib\/[A-Za-z0-9_./-]+\.js)/g;
        let m;
        while ((m = re.exec(String(value))) !== null) {
            const resolved = resolveLibId(m[1]);
            if (resolved) seeds.push(resolved);
        }
    }
    return seeds;
}

// lib modules a crashtest pack loads explicitly (loader class 6).
function packSeeds() {
    const seeds = [];
    for (const file of walk(path.join(ROOT, 'packs'), '.mjs').concat(walk(path.join(ROOT, 'packs'), '.js'))) {
        const src = read(file);
        const re = /loadAll\(\s*\[([^\]]*)\]/g;
        let m;
        while ((m = re.exec(src)) !== null) {
            const strRe = /'([^']+)'/g;
            let s;
            while ((s = strRe.exec(m[1])) !== null) {
                const resolved = resolveLibId(s[1]);
                if (resolved) seeds.push(resolved);
            }
        }
    }
    return seeds;
}

function main(argv) {
    const json = argv.includes('--json');
    const gate = argv.includes('--gate');
    const onlyIdx = argv.indexOf('--module');
    const only = onlyIdx >= 0 ? argv[onlyIdx + 1] : null;

    const modules = walk(LIB, '.js');
    const verdicts = new Map();   // abs -> { verdict, via: [] }
    for (const mod of modules) verdicts.set(mod, { verdict: 'ORPHAN', via: [] });

    const visit = (seed, kind, label) => {
        const queue = [[seed, kind, label]];
        const seen = new Set();
        while (queue.length) {
            const [file, edgeKind, via] = queue.shift();
            const key = file + '|' + edgeKind;
            if (seen.has(key)) continue;
            seen.add(key);
            const record = verdicts.get(file);
            if (record) {
                const rank = { static: 0, dynamic: 1, test: 2, orphan: 3 };
                if (rank[edgeKind] < rank[record.verdict === 'LIVE' ? 'static' : record.verdict === 'DYNAMIC' ? 'dynamic' : record.verdict === 'TEST-ONLY' ? 'test' : 'orphan']) {
                    record.verdict = edgeKind === 'static' ? 'LIVE' : edgeKind === 'dynamic' ? 'DYNAMIC' : 'TEST-ONLY';
                    record.via = [via];
                } else if (record.via.indexOf(via) < 0) {
                    record.via.push(via);
                }
            }
            let cached = EDGE_CACHE.get(file);
            if (!cached) { cached = edgesOf(file); EDGE_CACHE.set(file, cached); }
            const { statics, dynamics } = cached;
            const parent = isUnder(file, LIB) ? idOf(file) : via;
            for (const next of statics) queue.push([next, edgeKind, parent]);
            for (const dir of dynamics) {
                for (const mod of modules) {
                    if (isUnder(mod, dir)) queue.push([mod, 'dynamic', parent]);
                }
            }
        }
    };

    // Runtime entry points: bins, scripts and package scripts are static
    // consumers; crashtest packs are a dynamic (name-declared) consumer.
    const runtimeSeeds = walk(path.join(ROOT, 'bin'), '.js')
        .concat(walk(path.join(ROOT, 'scripts'), '.js'))
        .concat(packageScriptSeeds());
    for (const seed of runtimeSeeds) {
        visit(seed, 'static', idOf(seed));
    }
    for (const seed of packSeeds()) {
        visit(seed, 'dynamic', 'packs:loadAll');
    }

    // Test-only consumers, visited after runtime so LIVE wins.
    for (const seed of walk(path.join(ROOT, 'tests'), '.js')) {
        visit(seed, 'test', idOf(seed));
    }

    const rows = modules.map((mod) => ({
        id: idOf(mod),
        verdict: verdicts.get(mod).verdict,
        via: verdicts.get(mod).via
    })).sort((a, b) => a.id.localeCompare(b.id));

    if (only) {
        const row = rows.find((r) => r.id === only || r.id === only.replace(/^\.\//, ''));
        if (!row) { console.error('lib-census: not a lib module: ' + only); return 2; }
        console.log(JSON.stringify(row, null, 2));
        return 0;
    }

    if (json) {
        console.log(JSON.stringify({ generatedAt: new Date().toISOString(), total: rows.length, rows }, null, 2));
        return gate && rows.some((r) => r.verdict === 'ORPHAN') ? 1 : 0;
    }

    const counts = {};
    for (const verdict of VERDICTS) counts[verdict] = 0;
    for (const row of rows) counts[row.verdict] = (counts[row.verdict] || 0) + 1;

    console.log('lib-census: ' + rows.length + ' modules');
    for (const verdict of VERDICTS) console.log('  ' + verdict.padEnd(10) + String(counts[verdict]).padStart(4));
    const interesting = rows.filter((r) => r.verdict !== 'LIVE');
    if (interesting.length) {
        console.log('\nnot statically reachable from a runtime entry:');
        for (const row of interesting) {
            console.log('  ' + row.verdict.padEnd(10) + row.id + (row.via[0] ? '  <- ' + row.via[0] : ''));
        }
    }
    const orphans = rows.filter((r) => r.verdict === 'ORPHAN');
    if (gate && orphans.length) {
        console.error('\nlib-census: ' + orphans.length + ' ORPHAN module(s)');
        return 1;
    }
    return 0;
}

if (require.main === module) {
    process.exitCode = main(process.argv.slice(2));
}

module.exports = { main, edgesOf, stripComments, resolveSpec, resolveLibId };
