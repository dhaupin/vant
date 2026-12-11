#!/usr/bin/env node
/**
 * Install-script pins - what `npm install` of vant is allowed to EXECUTE
 * (vant#643, lane packaging).
 *
 * `npm ci` runs lifecycle scripts: the root package's `preinstall`/`install`/
 * `postinstall`, and the same three inside every dependency. A script is code
 * the consumer never read running with the consumer's credentials, which is why
 * `--ignore-scripts` exists. The question this suite answers is not "is a script
 * bad" but "which scripts run, and did someone decide?":
 *
 *   S1  the vant package itself declares NO install-time hook. A consumer who
 *       installs vant runs nothing of ours at install time.
 *   S2  the hooks vant DOES declare are pack/publish hooks, and they run on the
 *       packer's machine, never the consumer's. The set is pinned with a reason,
 *       so adding one is a decision and not a surprise.
 *   S3  the lockfile flags no dependency with `hasInstallScript` - if one
 *       appears, it needs an allow-list row that says what it runs.
 *   S4  the installed tree agrees with the lock: every `preinstall`/`install`/
 *       `postinstall` found on disk is allow-listed, and the on-disk set EQUALS
 *       the locked set (a lock that under-reports is the fail-open).
 *   S5  every bare `require()` in shipped code resolves to a builtin, a declared
 *       runtime dependency, or an optional module whose require sits inside a
 *       try/catch with a fallback. A new undeclared require fails here.
 *   S6  no shipped code shells out to a package binary (`node_modules/.bin` or
 *       an `execFile` of a dev tool). An install with no scripts still works
 *       because nothing at runtime asks for one.
 *
 * `prepare` is deliberately NOT in the install set: npm runs it for the root
 * project and for git dependencies, never for a registry dependency. The 20
 * installed packages that carry one are counted (S4) so the distinction is
 * measured, not assumed.
 *
 * Run: node tests/install-scripts.test.js
 * Exit: 0 = every pin held, 1 = at least one lied.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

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

// npm's own split (documented in `npm help scripts`):
//   install-time, for every package including dependencies:
const INSTALL_HOOKS = ['preinstall', 'install', 'postinstall'];
//   pack/publish time, on the machine that packs or publishes:
const PACK_HOOKS = ['prepack', 'postpack', 'prepublish', 'prepublishOnly', 'prepare', 'publish', 'postpublish'];

/** Hooks this package is allowed to declare, each with the reason it is safe. */
const ROOT_HOOK_ROWS = [
    {
        hook: 'prepack',
        why: 'runs on the PACKER machine before the tarball is written (scripts/check-package-posture.js); a consumer never runs it',
    },
    {
        hook: 'prepublishOnly',
        why: 'runs on the publisher machine before `npm publish` (the full check:battery); a consumer never runs it',
    },
];

/**
 * Dependencies that WOULD run an install script. Empty today; a row needs the
 * package name and what its script does, so a new one cannot arrive silently.
 */
const DEP_INSTALL_SCRIPTS = [
    // { name: 'sharp', why: 'downloads a prebuilt binary', verdict: 'accepted' },
];

/**
 * Bare requires in shipped code that are NOT in `dependencies`, each with the
 * fallback that makes them optional. Anything else fails S5.
 */
const OPTIONAL_REQUIRES = [
    {
        name: 'memstruct',
        why: 'dev-only family validator; lib/adapters/memstruct.js degrades to its own structural merge/lint when it is absent',
    },
    {
        name: '@xenova/transformers',
        why: 'optional local embedder; lib/embedders/local.js answers isAvailable() === false and refuses typed when it is absent',
    },
    {
        name: 'express',
        why: 'optional health door; lib/health.js keeps it null and the dashboard door reports itself unavailable',
    },
];

/** Dev tooling whose binary must never be executed by shipped code (S6). */
const TOOL_BINARIES = [
    'eslint', 'tsc', 'typescript', 'prestruct', 'eyestruct', 'crashtest',
    'packstruct', 'govstruct', 'poststruct', 'memstruct', 'monoforge', 'gamestruct',
];

const BUILTINS = new Set(require('module').builtinModules);

function readText(p) {
    return fs.readFileSync(p, 'utf8');
}

/** Every .js file under the shipped roots (index.js + lib/ + bin/). */
function shippedFiles() {
    const out = [path.join(ROOT, 'index.js')];
    const walk = (dir) => {
        let entries;
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_e) { return; }
        for (const e of entries) {
            const full = path.join(dir, e.name);
            if (e.isDirectory()) walk(full);
            else if (e.name.endsWith('.js')) out.push(full);
        }
    };
    walk(path.join(ROOT, 'lib'));
    walk(path.join(ROOT, 'bin'));
    return out.filter((f) => fs.existsSync(f));
}

function rel(p) {
    return path.relative(ROOT, p).split(path.sep).join('/');
}

/**
 * Blank out comments while keeping every byte offset, and report where the
 * string literals are. Two things this suite must not mistake for code:
 * a `require('x')` written in prose (the docs examples that live in index.js)
 * and a printed instruction such as `console.log('use require("vant/lib/..."))')`.
 */
function scanSource(text) {
    const out = text.split('');
    const strings = [];
    let i = 0;
    let quote = null;
    let quoteStart = 0;
    while (i < text.length) {
        const c = text[i];
        const n = text[i + 1];
        if (quote) {
            if (c === '\\') { i += 2; continue; }
            if (c === quote) { strings.push([quoteStart, i]); quote = null; }
            i++;
            continue;
        }
        if (c === '/' && n === '/') {
            while (i < text.length && text[i] !== '\n') { out[i] = ' '; i++; }
            continue;
        }
        if (c === '/' && n === '*') {
            out[i] = ' '; out[i + 1] = ' ';
            i += 2;
            while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) { if (text[i] !== '\n') out[i] = ' '; i++; }
            if (i < text.length) { out[i] = ' '; out[i + 1] = ' '; i += 2; }
            continue;
        }
        if (c === "'" || c === '"' || c === '`') { quote = c; quoteStart = i; i++; continue; }
        i++;
    }
    return { code: out.join(''), strings };
}

/** Comments blanked, nothing else changed. */
function stripComments(text) {
    return scanSource(text).code;
}

function lineIndex(text) {
    const starts = [0];
    for (let i = 0; i < text.length; i++) if (text[i] === '\n') starts.push(i + 1);
    return (offset) => {
        let lo = 0, hi = starts.length - 1;
        while (lo < hi) {
            const mid = (lo + hi + 1) >> 1;
            if (starts[mid] <= offset) lo = mid; else hi = mid - 1;
        }
        return lo + 1;
    };
}

/** Static `require('x')` hits with their offsets, so a caller can read context. */
function requiresIn(text) {
    const { code, strings } = scanSource(text);
    const lineOf = lineIndex(code);
    const inString = (offset) => strings.some(([a, b]) => offset >= a && offset <= b);
    const hits = [];
    const re = /\brequire\(\s*(['"])([^'"\n]+)\1\s*\)/g;
    let m;
    while ((m = re.exec(code)) !== null) {
        // A require whose keyword sits inside a string is text about a require.
        if (inString(m.index)) continue;
        hits.push({ spec: m[2], at: m.index, line: lineOf(m.index) });
    }
    return hits;
}

function isBare(spec) {
    return !spec.startsWith('.') && !path.isAbsolute(spec);
}

function isBuiltin(spec) {
    const bare = spec.startsWith('node:') ? spec.slice(5) : spec;
    return spec.startsWith('node:') || BUILTINS.has(bare) || BUILTINS.has(bare.split('/')[0]);
}

/** The package a specifier names (`@scope/pkg/sub` -> `@scope/pkg`). */
function packageOf(spec) {
    const parts = spec.split('/');
    return spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
}

const scriptNames = (scripts) => Object.keys(scripts || {});

// ---------- S1: the package itself runs nothing at install time ----------

test('S1 the vant package declares no install-time lifecycle hook', () => {
    const declared = scriptNames(PKG.scripts).filter((k) => INSTALL_HOOKS.includes(k));
    if (declared.length) {
        throw new Error(`install-time hook(s) on the package itself: ${declared.join(', ')} - these run on every consumer's machine; allow-list them in ROOT_HOOK_ROWS only if that is the decision`);
    }
});

test('S1b the three install hooks are the set npm runs for a dependency (the pin is not empty)', () => {
    if (INSTALL_HOOKS.length !== 3) throw new Error('the install-hook set changed: ' + INSTALL_HOOKS.join(','));
    if (!INSTALL_HOOKS.includes('postinstall')) throw new Error('postinstall fell out of the install set');
});

// ---------- S2: the hooks that DO exist run on the packer, not the consumer ----------

test('S2 every declared hook is a pinned pack/publish hook with a reason', () => {
    const declared = scriptNames(PKG.scripts).filter((k) => PACK_HOOKS.includes(k));
    const allowed = ROOT_HOOK_ROWS.map((r) => r.hook);
    const extra = declared.filter((h) => !allowed.includes(h));
    if (extra.length) {
        throw new Error(`unpinned pack/publish hook(s): ${extra.join(', ')} - add a ROOT_HOOK_ROWS row saying why it cannot run on a consumer machine`);
    }
    for (const r of ROOT_HOOK_ROWS) {
        if (!declared.includes(r.hook)) {
            throw new Error(`stale ROOT_HOOK_ROWS row: ${r.hook} is not declared (delete the row)`);
        }
        if (!PKG.scripts[r.hook] || !String(PKG.scripts[r.hook]).trim()) {
            throw new Error(`${r.hook} is declared with an empty command`);
        }
        if (String(r.why).length < 20) throw new Error(`${r.hook}: a row needs a real reason`);
    }
});

test('S2b no pack/publish hook is reachable from an install', () => {
    // The one way a pack hook could reach a consumer: an install hook that
    // calls it, or `prepare` (which npm DOES run for a git dependency).
    const declared = scriptNames(PKG.scripts).filter((k) => INSTALL_HOOKS.includes(k) || k === 'prepare');
    if (declared.length) throw new Error('a hook that can run on install is declared: ' + declared.join(','));
});

// ---------- S3: the lockfile flags no install script ----------

const lockPath = path.join(ROOT, 'package-lock.json');
const lock = JSON.parse(readText(lockPath));
const lockNodes = lock.packages || {};

test('S3 no locked dependency is flagged `hasInstallScript` without a row', () => {
    const flagged = Object.entries(lockNodes)
        .filter(([, v]) => v && v.hasInstallScript)
        .map(([k, v]) => ({ name: (v.name || k), version: v.version }));
    const allowed = DEP_INSTALL_SCRIPTS.map((r) => r.name);
    const unexpected = flagged.filter((f) => !allowed.includes(packageOf(f.name.replace(/^node_modules\//, ''))));
    if (unexpected.length) {
        throw new Error('install script(s) in the resolved tree: '
            + unexpected.map((f) => `${f.name}@${f.version}`).join(', ')
            + ' - add a DEP_INSTALL_SCRIPTS row naming what the script does');
    }
    for (const r of DEP_INSTALL_SCRIPTS) {
        if (!flagged.some((f) => packageOf(f.name) === r.name)) {
            throw new Error(`stale DEP_INSTALL_SCRIPTS row: ${r.name} is no longer flagged (delete the row)`);
        }
    }
});

// ---------- S4: the installed tree agrees with the lock ----------

function installedPackages() {
    const out = [];
    const walk = (dir, depth) => {
        if (depth > 4) return;
        let entries;
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_e) { return; }
        for (const e of entries) {
            if (!e.isDirectory() || e.name.startsWith('.')) continue;
            const full = path.join(dir, e.name);
            if (e.name.startsWith('@')) { walk(full, depth); continue; }
            const pj = path.join(full, 'package.json');
            if (fs.existsSync(pj)) {
                try { out.push({ dir: full, pkg: JSON.parse(readText(pj)) }); } catch (_e) { /* unreadable: not a package */ }
            }
            walk(path.join(full, 'node_modules'), depth + 1);
        }
    };
    walk(path.join(ROOT, 'node_modules'), 0);
    return out;
}

test('S4 no installed package carries an install-time hook outside the allow-list', () => {
    const installed = installedPackages();
    if (installed.length === 0) {
        console.log('    (node_modules absent: the lock check S3 is the whole verdict here)');
        return;
    }
    const hits = [];
    let prepareOnly = 0;
    for (const { dir, pkg } of installed) {
        const names = scriptNames(pkg.scripts);
        const install = names.filter((k) => INSTALL_HOOKS.includes(k));
        if (install.length) {
            hits.push({
                name: pkg.name + '@' + pkg.version,
                dir: rel(dir),
                what: install.map((k) => `${k}: ${pkg.scripts[k]}`).join(' ; '),
            });
        } else if (names.includes('prepare')) {
            // npm does not run `prepare` for a registry dependency: it runs for
            // the root project and for git dependencies only.
            prepareOnly++;
        }
    }
    const allowed = DEP_INSTALL_SCRIPTS.map((r) => r.name);
    const unexpected = hits.filter((h) => !allowed.includes(packageOf(h.name.split('@')[0])));
    if (unexpected.length) {
        throw new Error('install-time hook(s) on disk: ' + unexpected.map((h) => `${h.name} (${h.dir}) -> ${h.what}`).join(' | '));
    }
    if (prepareOnly === 0) {
        throw new Error('the walk found no `prepare`-only package, so it probably did not walk node_modules - the distinction this suite depends on is unmeasured');
    }
    console.log(`    (${installed.length} installed packages, ${prepareOnly} carry only a \`prepare\` script, which npm does not run for a registry dependency)`);
});

test('S4b the on-disk install set equals the locked one (an under-reporting lock is the fail-open)', () => {
    const installed = installedPackages();
    if (installed.length === 0) return;
    const onDisk = installed
        .filter(({ pkg }) => scriptNames(pkg.scripts).some((k) => INSTALL_HOOKS.includes(k)))
        .map(({ pkg }) => pkg.name);
    const locked = Object.entries(lockNodes)
        .filter(([, v]) => v && v.hasInstallScript)
        .map(([k, v]) => packageOf((v.name || k).replace(/^node_modules\//, '')));
    const missingFromLock = onDisk.filter((n) => !locked.includes(n));
    if (missingFromLock.length) {
        throw new Error('installed packages run install scripts the lockfile does not flag: ' + missingFromLock.join(', ')
            + ' - regenerate the lock so the census is honest');
    }
});

// ---------- S5: shipped requires resolve to something a clean install has ----------

test('S5 every bare require in shipped code is a builtin, a runtime dependency or a documented optional', () => {
    const deps = new Set([
        ...Object.keys(PKG.dependencies || {}),
        ...Object.keys(PKG.optionalDependencies || {}),
        ...Object.keys(PKG.peerDependencies || {}),
    ]);
    const optional = new Map(OPTIONAL_REQUIRES.map((r) => [r.name, r]));
    const offenders = [];
    const unguarded = [];
    for (const file of shippedFiles()) {
        const text = readText(file);
        for (const hit of requiresIn(text)) {
            if (!isBare(hit.spec) || isBuiltin(hit.spec)) continue;
            const name = packageOf(hit.spec);
            if (name === PKG.name) continue; // the package requiring itself by name
            if (deps.has(name)) continue;
            const row = optional.get(name);
            if (!row) {
                offenders.push(`${rel(file)}:${hit.line} requires '${hit.spec}' (not in dependencies, not in OPTIONAL_REQUIRES)`);
                continue;
            }
            // An optional module must be required inside a try that has a catch
            // after it - otherwise an absent package is an uncaught crash, not a
            // degraded feature.
            const window = text.slice(Math.max(0, hit.at - 300), hit.at + 600);
            const hasTry = /\btry\s*\{/.test(text.slice(0, hit.at));
            if (!hasTry || !/\bcatch\s*\(/.test(window)) {
                unguarded.push(`${rel(file)}: '${hit.spec}' is optional but its require has no try/catch fallback`);
            }
        }
    }
    if (offenders.length) throw new Error(offenders.slice(0, 4).join(' | '));
    if (unguarded.length) throw new Error(unguarded.slice(0, 4).join(' | '));
});

test('S5b every OPTIONAL_REQUIRES row is real and carries a fallback reason', () => {
    const text = shippedFiles().map((f) => requiresIn(readText(f)).map((h) => `require('${h.spec}')`).join('\n')).join('\n');
    for (const row of OPTIONAL_REQUIRES) {
        if (!new RegExp(`require\\(\\s*['"]${row.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`).test(text)) {
            throw new Error(`stale OPTIONAL_REQUIRES row: nothing requires '${row.name}' (delete the row)`);
        }
        if (String(row.why).length < 20) throw new Error(`${row.name}: a row needs the fallback it explains`);
    }
});

// ---------- S6: nothing at runtime asks for a package binary ----------

test('S6 shipped code never shells out to a package binary', () => {
    const offenders = [];
    for (const file of shippedFiles()) {
        const text = stripComments(readText(file));
        const lines = text.split('\n');
        lines.forEach((line, i) => {
            if (/node_modules[\\/]\.bin/.test(line) || /(^|[^.\w])\.bin[\\/]/.test(line)) {
                offenders.push(`${rel(file)}:${i + 1} reaches into node_modules/.bin`);
            }
            for (const bin of TOOL_BINARIES) {
                // `execFileSync('eslint', ...)` and `execSync('eslint .')` both
                // run the binary; a name followed by a space, a quote or the
                // closing paren is the call, `eslintx` is not.
                const re = new RegExp(`(execFile|execFileSync|exec|execSync|spawn|spawnSync)\\s*\\(\\s*['"\`]${bin}(?=['"\`\\s])`);
                if (re.test(line)) offenders.push(`${rel(file)}:${i + 1} runs the '${bin}' binary`);
            }
        });
    }
    if (offenders.length) throw new Error(offenders.slice(0, 4).join(' | '));
});

// ---------- S7: the verdict a `--ignore-scripts` consumer can act on ----------

test('S7 the verdict: `npm ci --ignore-scripts` suppresses no script that vant needs', () => {
    const rootInstall = scriptNames(PKG.scripts).filter((k) => INSTALL_HOOKS.includes(k));
    if (rootInstall.length) throw new Error('the package has its own install hook, so --ignore-scripts changes its behaviour');
    const depsWithScripts = DEP_INSTALL_SCRIPTS.length;
    if (depsWithScripts === 0) {
        // Nothing to suppress, and S6 proved nothing at runtime needs a binary
        // that an install script would have produced.
        return;
    }
    throw new Error(`${depsWithScripts} dependency install script(s) are accepted - document what --ignore-scripts would skip for a consumer`);
});

console.log(`\n=== install-script pins: ${pass} passed, ${fail} failed ===`);
if (fail) {
    for (const f of failures) console.log('  - ' + f);
    process.exit(1);
}
