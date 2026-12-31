#!/usr/bin/env node
/**
 * install-smoke — does the PACKED artifact work when INSTALLED?
 *
 * Every other gate runs the tree. That is the blind spot: `package.json`
 * `files` decides what ships, and a file that a bin requires but that the
 * allowlist omits is invisible in-tree and fatal in an install. `models/` is
 * deliberately not shipped (the starter brain is seeded by `vant init`), so
 * "works in the checkout" proves nothing about "works after npm i".
 *
 * What this does, in a temp dir (nothing is written to the checkout):
 *   1. `npm pack` the tree,
 *   2. install the tarball into a throwaway prefix,
 *   3. run the installed `vant` from a cwd that is NOT the repo: --version,
 *      --help, health --json (fresh, must be an honest ok:false), init --yes,
 *      health --json (must be ok:true), islands list,
 *   4. check the runtime require graph against the shipped file set.
 *
 * Usage:
 *   node scripts/install-smoke.js            # human table, exits 1 on failure
 *   node scripts/install-smoke.js --json     # machine summary
 *   node scripts/install-smoke.js --keep     # leave the temp dir for debugging
 *
 * The cheap, CI-sized half of this is `tests/install-graph.test.js` (no pack
 * of the tarball, no install); this script is the full proof and is meant for
 * a release check.
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');

// ---------------------------------------------------------------- scanner
// Extract require('...') specifiers from CODE only. A regex cannot do this:
// several bins print `require('./x')` inside help text, and a packaging check
// that "finds" those reports defects that cannot happen.
function skipString(src, i) {
    const q = src[i];
    for (let j = i + 1; j < src.length; j++) {
        if (src[j] === '\\') { j++; continue; }
        if (src[j] === q) return j + 1;
    }
    return src.length;
}

function skipTemplate(src, i) {
    // Consumes the whole template, including ${...}. A require inside an
    // interpolation is therefore not seen — a false NEGATIVE we accept, since
    // the alternative (re-parsing every expression) is a real parser.
    for (let j = i + 1; j < src.length; j++) {
        if (src[j] === '\\') { j++; continue; }
        if (src[j] === '`') return j + 1;
    }
    return src.length;
}

function _scan(src) {
    const out = [];
    let i = 0;
    while (i < src.length) {
        const c = src[i];
        if (c === '/' && src[i + 1] === '/') {
            const e = src.indexOf('\n', i);
            if (e < 0) break;
            i = e;
            continue;
        }
        if (c === '/' && src[i + 1] === '*') {
            const e = src.indexOf('*/', i + 2);
            i = e < 0 ? src.length : e + 2;
            continue;
        }
        if (c === '"' || c === "'") { i = skipString(src, i); continue; }
        if (c === '`') { i = skipTemplate(src, i); continue; }
        if (src.startsWith('require', i) && !/[A-Za-z0-9_$.]/.test(src[i - 1] || '') && !/[A-Za-z0-9_$]/.test(src[i + 7] || '')) {
            let j = i + 7;
            while (/\s/.test(src[j] || '')) j++;
            if (src[j] === '(') {
                j++;
                while (/\s/.test(src[j] || '')) j++;
                const q = src[j];
                if (q === '"' || q === "'") {
                    const end = src.indexOf(q, j + 1);
                    if (end > 0) {
                        const spec = src.slice(j + 1, end);
                        // `require('./' + name)` is a dynamic load: the static
                        // prefix is not a file and cannot be judged here.
                        const after = src.slice(end + 1).match(/^\s*([+\s\S]?)/);
                        const dynamic = (after && after[1] === '+') || spec.endsWith('/');
                        out.push({ spec, dynamic });
                        i = end + 1;
                        continue;
                    }
                }
            }
        }
        i++;
    }
    return out;
}

function scanRequires(src) {
    return _scan(src).map((r) => r.spec);
}

// ------------------------------------------------------------- pack helpers
function packList() {
    const r = spawnSync('npm', ['pack', '--dry-run', '--json'], { cwd: ROOT, encoding: 'utf8', timeout: 120000 });
    if (r.status !== 0) throw new Error('npm pack --dry-run failed: ' + (r.stderr || '').trim());
    const raw = JSON.parse(r.stdout);
    // npm 11 answers an object keyed by package name, npm 10 an array.
    return Array.isArray(raw) ? raw[0] : Object.values(raw)[0];
}

const RUNTIME_ROOTS = ['index.js', 'bin', 'lib'];

function runtimeFiles() {
    const files = [];
    for (const rel of RUNTIME_ROOTS) {
        const abs = path.join(ROOT, rel);
        if (!fs.existsSync(abs)) continue;
        if (fs.statSync(abs).isDirectory()) {
            (function walk(dir) {
                for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
                    const p = path.join(dir, ent.name);
                    if (ent.isDirectory()) {
                        if (ent.name === 'node_modules') continue;
                        walk(p);
                    } else if (ent.name.endsWith('.js')) {
                        files.push(path.relative(ROOT, p).split(path.sep).join('/'));
                    }
                }
            })(abs);
        } else {
            files.push(rel);
        }
    }
    return files;
}

// Bare specifiers that legitimately are not in `dependencies`, each with the
// reason it is allowed. Everything else without a dependency row is a bug:
// the install will not have it.
const OPTIONAL_AT_RUNTIME = {
    memstruct: 'optional interchange adapter, loaded opportunistically (devDependency by design)',
    typescript: 'lazy, only for the TS tooling path; absent is degraded, not fatal',
    express: 'optional HTTP front end, absence is handled by the caller',
    '@xenova/transformers': 'optional local embedder, absence falls back',
    ethers: 'optional chain adapter, absence falls back',
    stripe: 'optional payments adapter, absence falls back',
};

// Modules a shipped file deliberately requires by name while the module is
// NOT shipped. Each entry is a documented gap in the surface, not a packaging
// slip, and G7 fails if the module appears (so the entry cannot rot silently).
const KNOWN_ABSENT_REQUIRES = {
    // (T1025) `run.js` is a DEV-ONLY entry point (it boots the repo from
    // source); the published tarball does not carry it. bin/build-test.js
    // requires it behind an existsSync guard so the check survives the public
    // release shape - the specifier stays LITERAL on purpose, because the
    // model-authority scan cannot read a computed path (vant#814).
    'bin/build-test.js': {
        '../run.js': 'dev-only entry, not packed - the caller guards with existsSync and the absence is the public-release shape',
    },
    'lib/connectors/index.js': {
        './qdrant': 'NOT SHIPPED YET - the qdrant() factory throws until the connector lands (file header)',
        './weaviate': 'NOT SHIPPED YET - the weaviate() factory throws until the connector lands (file header)',
    },
};

function graphReport() {
    const packed = packList();
    const shipped = new Set(packed.files.map((f) => f.path));
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    const deps = new Set(Object.keys(pkg.dependencies || {}));
    const builtins = new Set(require('module').builtinModules);

    const missing = [];      // shipped file requires a file that is not shipped
    const knownAbsent = [];  // ... but the gap is documented and deliberate
    const undeclared = [];   // shipped file requires a package with no dependency row
    let calls = 0;
    let dynamic = 0;

    for (const file of runtimeFiles()) {
        const src = fs.readFileSync(path.join(ROOT, file), 'utf8');
        for (const { spec, dynamic: isDynamic } of _scan(src)) {
            calls++;
            if (isDynamic) { dynamic++; continue; }
            if (spec.startsWith('.')) {
                const base = path.posix.normalize(path.posix.join(path.posix.dirname(file), spec));
                const cands = [base, base + '.js', base + '.json', base + '.cjs', base + '.node', base + '/index.js'];
                if (!cands.some((c) => shipped.has(c))) {
                    const known = KNOWN_ABSENT_REQUIRES[file] && KNOWN_ABSENT_REQUIRES[file][spec];
                    if (known) knownAbsent.push({ from: file, spec, reason: known });
                    else missing.push({ from: file, spec, tried: cands[0] });
                }
            } else if (!spec.startsWith('node:')) {
                const top = spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0];
                if (!builtins.has(top) && !deps.has(top) && !Object.prototype.hasOwnProperty.call(OPTIONAL_AT_RUNTIME, top)) {
                    undeclared.push({ from: file, spec, top });
                }
            }
        }
    }

    const binMissing = [];
    for (const [name, target] of Object.entries(pkg.bin || {})) {
        const rel = target.replace(/^\.\//, '');
        if (!shipped.has(rel)) binMissing.push({ name, target });
    }

    // `scripts/` is dev rig, with ONE exception: the packaging allowlist ships
    // `scripts/require-app-deps.js` because every shipped app's build script runs
    // it (see package.json `files` and release-verify's ALLOWED_SHIP).
    const SHIPPED_SCRIPTS = new Set(['scripts/require-app-deps.js']);
    const forbidden = packed.files
        .map((f) => f.path)
        .filter((p) => !SHIPPED_SCRIPTS.has(p))
        .filter((p) => /^(models\/private|packs\/control|web\/home|tests|labs|scripts|\.git|\.wt)\//.test(p)
            || /(^|\/)\.env$/.test(p) || /(^|\/)node_modules\//.test(p) || /\.tgz$/.test(p));

    return { packed, shipped, missing, knownAbsent, undeclared, binMissing, forbidden, calls, dynamic, runtimeFiles: runtimeFiles().length };
}

// ------------------------------------------------------------ install smoke
function makeDirs() {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-install-smoke-'));
    return {
        tmp,
        prefix: path.join(tmp, 'prefix'),
        home: path.join(tmp, 'home'),
        work: path.join(tmp, 'work'),
        cache: path.join(tmp, 'npm-cache'),
    };
}

function cleanEnv(dirs) {
    const env = { ...process.env, HOME: dirs.home, npm_config_cache: dirs.cache, NODE_NO_WARNINGS: '1' };
    for (const k of Object.keys(env)) {
        if (/^VANT_/.test(k) || k === 'MODEL_PATH') delete env[k];
    }
    return env;
}

function run(bin, args, dirs) {
    const r = spawnSync(process.execPath, [bin, ...args], {
        cwd: dirs.work,
        env: cleanEnv(dirs),
        encoding: 'utf8',
        timeout: 120000,
    });
    return { code: r.status, signal: r.signal, out: r.stdout || '', err: r.stderr || '' };
}

function parseJson(text) {
    try { return JSON.parse(text); } catch (e) { return null; }
}

function main() {
    const asJson = process.argv.includes('--json');
    const keep = process.argv.includes('--keep');
    const dirs = makeDirs();
    for (const d of [dirs.prefix, dirs.home, dirs.work, dirs.cache]) fs.mkdirSync(d, { recursive: true });
    const steps = [];
    const record = (name, ok, detail) => steps.push({ name, ok, detail });
    let installed = null;
    let graph = null;
    let tmp = dirs.tmp;

    try {
        // 1. pack (into the temp dir: the checkout must stay clean)
        const pack = spawnSync('npm', ['pack', '--json', '--pack-destination', tmp], { cwd: ROOT, encoding: 'utf8', timeout: 120000 });
        if (pack.status !== 0) throw new Error('npm pack failed: ' + (pack.stderr || '').trim());
        const raw = JSON.parse(pack.stdout);
        const meta = Array.isArray(raw) ? raw[0] : Object.values(raw)[0];
        const tgz = path.join(tmp, meta.filename);
        record('pack', fs.existsSync(tgz), `${meta.entryCount} entries, ${meta.size} bytes`);

        // 2. install into a throwaway prefix
        const inst = spawnSync('npm', ['install', '--prefix', dirs.prefix, '--no-audit', '--no-fund', tgz], {
            cwd: tmp, encoding: 'utf8', timeout: 300000, env: cleanEnv(dirs),
        });
        const binRel = path.join(dirs.prefix, 'node_modules', '.bin', 'vant');
        installed = fs.existsSync(binRel);
        record('install', inst.status === 0 && installed, installed ? 'bin linked' : (inst.stderr || '').trim().slice(0, 200));

        // 3. run the installed CLI from a cwd that is NOT the repo
        const version = run(binRel, ['--version'], dirs);
        record('--version', version.code === 0 && new RegExp(meta.version.replace(/\./g, '\\.')).test(version.out),
            `exit ${version.code}, ${JSON.stringify(version.out.trim().slice(0, 40))}`);

        const help = run(binRel, ['--help'], dirs);
        record('--help', help.code === 0 && /Usage: vant/.test(help.out), `exit ${help.code}`);

        const freshHealth = run(binRel, ['health', '--json'], dirs);
        const freshReport = parseJson(freshHealth.out);
        // A fresh install has no brain/config, so ok:false and exit 1 is the
        // HONEST answer; what would be wrong is a crash or non-JSON output.
        record('health --json (fresh)', freshReport !== null && freshReport.ok === false && freshHealth.code === 1,
            freshReport ? `ok=${freshReport.ok}, exit ${freshHealth.code}` : 'not JSON: ' + freshHealth.err.trim().slice(0, 120));

        const init = run(binRel, ['init', '--yes'], dirs);
        const seeded = fs.existsSync(path.join(dirs.work, 'models')) && fs.existsSync(path.join(dirs.work, 'config.ini'));
        record('init --yes', init.code === 0 && seeded, seeded ? 'models/ + config.ini written' : `exit ${init.code}`);

        const health = run(binRel, ['health', '--json'], dirs);
        const report = parseJson(health.out);
        record('health --json (after init)', report !== null && report.ok === true && health.code === 0,
            report ? `ok=${report.ok}, ${report.checks.length} checks` : 'not JSON: ' + health.err.trim().slice(0, 120));

        const islands = run(binRel, ['islands', 'list'], dirs);
        record('islands list', islands.code === 0 && /identity/.test(islands.out), `exit ${islands.code}`);

        // 4. the cheap invariant: the shipped set must satisfy the require graph
        graph = graphReport();
        record('require graph', graph.missing.length === 0 && graph.undeclared.length === 0 && graph.binMissing.length === 0,
            `${graph.calls} requires over ${graph.runtimeFiles} runtime files; missing ${graph.missing.length}, undeclared ${graph.undeclared.length}`);
        record('no forbidden files packed', graph.forbidden.length === 0, graph.forbidden.slice(0, 5).join(', ') || 'clean');
    } catch (e) {
        record('smoke', false, e.message);
    } finally {
        if (!keep) fs.rmSync(tmp, { recursive: true, force: true });
    }

    const failed = steps.filter((s) => !s.ok);
    if (asJson) {
        console.log(JSON.stringify({ ok: failed.length === 0, kept: keep ? tmp : null, steps, graph: graph && {
            entries: graph.packed.entryCount,
            missing: graph.missing, undeclared: graph.undeclared, binMissing: graph.binMissing, forbidden: graph.forbidden,
        } }, null, 2));
    } else {
        console.log('\nINSTALL SMOKE — packed tarball, installed into a throwaway prefix\n');
        for (const s of steps) console.log(`  ${s.ok ? 'PASS' : 'FAIL'}  ${s.name.padEnd(26)} ${s.detail || ''}`);
        if (graph) {
            for (const m of graph.missing) console.log(`        missing from the package: ${m.spec} (from ${m.from}) -> ${m.tried}`);
            for (const u of graph.undeclared) console.log(`        undeclared at runtime: ${u.top} (from ${u.from})`);
            for (const b of graph.binMissing) console.log(`        bin target not shipped: ${b.name} -> ${b.target}`);
        }
        console.log(`\n  ${steps.length - failed.length}/${steps.length} passed${failed.length ? ' — INSTALL IS BROKEN' : ''}`);
        if (keep) console.log(`  kept: ${tmp}`);
    }
    process.exit(failed.length === 0 ? 0 : 1);
}

if (require.main === module) main();

module.exports = { scanRequires, graphReport, packList, runtimeFiles, OPTIONAL_AT_RUNTIME, KNOWN_ABSENT_REQUIRES };
