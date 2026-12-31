#!/usr/bin/env node
/**
 * npm tarball pins - what `npm pack` actually puts in a consumer's hands
 * (vant#642, lane packaging).
 *
 * The release ships the pod (bin/, lib/, index.js), the dashboard, relay and
 * shared kit sources (web/dashboard, web/relay, web/kit), packs/public, the
 * public brain template (models/public) and the example configs (T1019).
 * web/home, models/private, packs/control and build residue stay out. This
 * suite is the boundary that keeps those calls honest instead of re-litigating
 * them:
 *
 *   T1  the artifact is a pure function of the TREE, not of this machine:
 *       it carries no path git ignores (a frontend's `dist`, its
 *       `node_modules`, `.env`, tsbuildinfo, the prestruct cache) - a packer
 *       who ran a build must not ship their build to everyone else.
 *   T2  no build output under a frontend's `dist`, and the honest reason is
 *       named: Mode B (`VANT_MCP_SERVE_WEB=web/dashboard`, lib/mcp.js) serves
 *       `<frontend>/dist` from the CONSUMER's build, so the packer's dist is
 *       unrelated bytes, and a frontend's `src` is what lets a consumer build it.
 *   T3  no frontend `node_modules`.
 *   T4  no secrets or operator data: `.env*`, `models/private/**`, `*.zip`,
 *       `*.log`, `*.pem`/`*.key`, `.DS_Store`.
 *   T5  `package.json`'s `files` and the tarball agree: every shipped path is
 *       under a declared positive entry, every `!` negation holds, and the
 *       always-included npm files are the only exceptions.
 *   T6  the size ceiling: entries, unpacked bytes and packed bytes.
 *
 * Run: node tests/npm-tarball.test.js
 * Exit: 0 = every pin held, 1 = at least one lied.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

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

/**
 * A row that lets a class of tarball path through, WITH the reason it ships.
 * The reason is required: an unexplained row is the same as no decision.
 */
const SHIPPING_ROWS = [
    {
        id: 'web-src',
        // A consumer's Mode B build reads <frontend>/src; the source is the
        // thing that has to travel, never the output.
        match: (p) => /^web\/[^/]+\/(src|public|functions)\//.test(p),
        why: 'Mode B serves <frontend>/dist built on the consumer machine, so src/ + public/ are what a consumer needs to build it',
    },
    {
        id: 'web-kit-build-preflight',
        // Every shipped app's build/typecheck/test script runs this guard first,
        // so an installed app can build from the tarball alone. It lives in the
        // kit because `scripts/` is the dev toolbox and does not ship (the
        // release rehearsal's first run found the installed build dying on
        // MODULE_NOT_FOUND without it).
        match: (p) => /^web\/kit\/scripts\/require-app-deps\.js$/.test(p),
        why: 'the frontends build preflight, run by each shipped app before typecheck/test/build; without it npm run build in an installed app dies on MODULE_NOT_FOUND',
    },
    {
        id: 'web-kit',
        // lib/api.js and lib/traveler.js both cite the kit as the plain-copy
        // source of the r/2 and tr/1 wire contracts; a consumer reading the
        // contract needs the copy that lib mirrors, not a doc about it.
        // scripts/ travels for the same reason in the other direction: the
        // shipped apps' own npm scripts run require-app-deps.js, so an
        // installed web/dashboard dies on MODULE_NOT_FOUND without it (vant#902).
        match: (p) => /^web\/kit\/(contracts|components|scripts)\//.test(p),
        why: 'the shared wire contracts (r/2, tr/1) live here and lib mirrors them, and scripts/ is the app build guard the shipped frontends run from their own npm scripts',
    },
    {
        id: 'web-kit-scripts',
        // The shipped app build guard lives in the kit so an installed
        // dashboard can run its preflight before the build.
        match: (p) => /^web\/kit\/scripts\//.test(p),
        why: 'the app-deps build guard ships with the kit so an installed dashboard can run its build preflight',
    },
    {
        id: 'web-kit-scripts',
        // The kit's own build guard moved out of the pod's scripts/ into the
        // kit (e137873e7): the guard belongs to the app it guards, and a
        // consumer building a frontend from the tarball needs the guard that
        // refuses a missing install beside the kit it checks.
        match: (p) => /^web\/kit\/scripts\//.test(p),
        why: 'the app-install guard ships with the kit it guards, so a consumer building a frontend from the tarball runs the same check the pod does',
    },
    {
        id: 'web-source-files',
        match: (p) => /^web\/[^/]+\/(index\.html|vite\.config\.(js|mjs|ts)|ssr\.config\.js|tsconfig\.json|postcss\.config\.(js|mjs)|tailwind\.config\.(js|cjs|mjs)|eslint\.config\.(js|mjs)|package(-lock)?\.json|README\.md|wrangler\.(toml|jsonc?)|_headers|_redirects|robots\.txt|favicon\.(svg|ico|png))$/.test(p),
        why: 'a frontend is a repo of its own; these files are its build inputs and hosting config, and package-lock.json makes its documented npm ci work from the tarball',
    },
    {
        id: 'web-docs',
        match: (p) => /^web\/[^/]+\/docs\//.test(p),
        why: 'public API docs linked from the frontend README; the README ships, so its linked docs travel with it',
    },
];

/** Paths the issue names as "never ship", with the class that makes them a finding. */
const NEVER = [
    { id: 'dist', match: (p) => /^web\/[^/]+\/dist\//.test(p), why: 'a build of the packer\'s machine, not of the consumer\'s tree' },
    { id: 'node_modules', match: (p) => /(^|\/)node_modules\//.test(p), why: 'installed dependencies are the consumer\'s npm ci, not ours' },
    { id: 'env', match: (p) => /(^|\/)\.env(?!\.example$)(\.|$)/.test(p), why: 'an environment file can carry a live credential; .env.example is the only placeholder' },
    { id: 'private-brain', match: (p) => p.startsWith('models/private/'), why: 'operator brain data never leaves the operator' },
    { id: 'archive', match: (p) => /\.(zip|tar|tgz|tar\.gz)$/.test(p), why: 'a nested archive is an unauditable payload' },
    { id: 'log', match: (p) => /\.(log|pid)$/.test(p), why: 'a run log can carry paths, tokens and prompts' },
    { id: 'key-material', match: (p) => /\.(pem|key|p12|pfx)$/.test(p) || /(^|\/)id_(rsa|ed25519)/.test(p), why: 'key material in a published artifact is a rotation event' },
    { id: 'os-junk', match: (p) => /(^|\/)(\.DS_Store|Thumbs\.db)$/.test(p), why: 'OS metadata is noise in every install' },
];

// npm always includes these whatever `files` says (docs: package.json, README,
// LICENSE/LICENCE, CHANGELOG and the main/bin targets).
const ALWAYS_INCLUDED = [
    /^package\.json$/,
    /^README(\.[a-z]+)?$/i,
    /^LICEN[CS]E(\.[a-z]+)?$/i,
    /^CHANGELOG(\.[a-z]+)?$/i,
    /^index\.js$/,
    /^bin\//,
];

let cached = null;
/** The REAL `npm pack --dry-run --json` inventory, parsed across npm majors. */
function pack() {
    if (cached) return cached;
    let out;
    try {
        out = execFileSync('npm', ['pack', '--dry-run', '--json'], {
            cwd: ROOT,
            encoding: 'utf8',
            timeout: 180000,
            maxBuffer: 64 * 1024 * 1024,
            stdio: ['ignore', 'pipe', 'pipe'],
        });
    } catch (e) {
        throw new Error('npm pack --dry-run failed: ' + String((e.stderr || e.message) || '').trim().slice(-300));
    }
    const parsed = JSON.parse(out);
    // npm <=11 answers an array; npm 12 (bundled with the newer node) answers
    // an object keyed by package name. Same row either way.
    const row = Array.isArray(parsed) ? parsed[0] : (parsed && parsed.filename ? parsed : Object.values(parsed || {})[0]);
    if (!row || !Array.isArray(row.files)) {
        throw new Error('npm pack --json answered no file inventory: ' + String(out).slice(0, 200));
    }
    cached = {
        files: row.files.map((f) => ({ path: String(f.path).replace(/\\/g, '/'), size: Number(f.size) || 0 })),
        packed: Number(row.size) || 0,
        unpacked: Number(row.unpackedSize) || 0,
    };
    return cached;
}

/** Paths git ignores, asked of git itself so every .gitignore rule counts. */
function ignoredPaths(paths) {
    if (!paths.length) return new Set();
    try {
        const out = execFileSync('git', ['check-ignore', '--no-index', '--stdin', '-z'], {
            cwd: ROOT,
            input: paths.join('\0') + '\0',
            encoding: 'utf8',
            timeout: 60000,
            maxBuffer: 64 * 1024 * 1024,
        });
        return new Set(out.split('\0').filter(Boolean));
    } catch (e) {
        // git check-ignore exits 1 when NOTHING matches - that is a pass.
        if (e.status === 1) return new Set();
        throw new Error('git check-ignore could not answer: ' + String((e.stderr || e.message) || '').trim());
    }
}

function nameClass(list, limit = 6) {
    const shown = list.slice(0, limit).join(', ');
    return list.length > limit ? shown + ` (+${list.length - limit} more)` : shown;
}

function bytes(n) {
    return (n / (1024 * 1024)).toFixed(2) + ' MiB';
}

/** Translate one `files` entry into a predicate over tarball paths. */
function filesEntryMatches(entry) {
    const e = entry.replace(/^\.\//, '');
    if (e.endsWith('/')) {
        const dir = e.slice(0, -1);
        return (p) => p === dir || p.startsWith(dir + '/');
    }
    if (e.includes('*')) {
        const rx = new RegExp('^' + e.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*') + '$');
        // A starred DIRECTORY entry (`web/*`) also admits everything under it.
        const dirish = new RegExp('^' + e.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*') + '/');
        return (p) => rx.test(p) || dirish.test(p);
    }
    return (p) => p === e || p.startsWith(e + '/');
}

function main() {
    console.log('\n\ud83d\udce6  NPM TARBALL (vant#642)\n');

    const { files, packed, unpacked } = pack();
    const paths = files.map((f) => f.path);
    const sizeOf = new Map(files.map((f) => [f.path, f.size]));
    const webFiles = paths.filter((p) => p.startsWith('web/'));

    console.log(`  measured: ${paths.length} entries, ${bytes(unpacked)} unpacked, ${bytes(packed)} packed`);
    console.log(`  web/: ${webFiles.length} entries (${(100 * webFiles.length / paths.length).toFixed(0)}% of the artifact)\n`);

    // ---- T1: the artifact is a function of the tree, not of this machine ----
    test('T1 the tarball carries no gitignored path (a local build must not travel)', () => {
        const ignored = ignoredPaths(paths);
        const leaked = paths.filter((p) => ignored.has(p));
        if (leaked.length) {
            throw new Error(
                `${leaked.length} ignored path(s) shipped, e.g. ${nameClass(leaked)}. ` +
                '`files` ships whole directories, so whatever this machine built inside one of them ' +
                'rides along. The fix is a negation in package.json `files` (e.g. "!web/*/dist").'
            );
        }
    });

    // ---- T2: no build output, and the reason is named ----
    test('T2 no web/*/dist build output ships', () => {
        const dist = paths.filter((p) => NEVER[0].match(p));
        if (dist.length) {
            const bytesShipped = dist.reduce((n, p) => n + (sizeOf.get(p) || 0), 0);
            throw new Error(
                `${dist.length} file(s) under web/*/dist (${bytes(bytesShipped)}), e.g. ${nameClass(dist)}. ` +
                'Mode B serves <frontend>/dist from the CONSUMER build (lib/mcp.js serveWeb), so the ' +
                'packer\'s dist is unrelated bytes; the source that lets a consumer build it already ships.'
            );
        }
    });

    // ---- T3: no installed dependency tree ----
    test('T3 no node_modules ships', () => {
        const hits = paths.filter((p) => NEVER[1].match(p));
        if (hits.length) throw new Error(`${hits.length} dependency file(s): ${nameClass(hits)}`);
    });

    // ---- T4: no secrets, operator data or unauditable payloads ----
    for (const rule of NEVER.slice(2)) {
        test(`T4 no ${rule.id} ships (${rule.why})`, () => {
            const hits = paths.filter((p) => rule.match(p));
            if (hits.length) throw new Error(`${hits.length} file(s): ${nameClass(hits)} - ${rule.why}`);
        });
    }

    // ---- T5: `files` and the tarball agree ----
    test('T5 every shipped path is under a declared `files` entry, and every `!` holds', () => {
        const entries = Array.isArray(PKG.files) ? PKG.files : [];
        if (!entries.length) throw new Error('package.json declares no `files` array - the artifact is whatever the directory happens to hold');
        const positive = entries.filter((e) => !e.startsWith('!')).map(filesEntryMatches);
        const negative = entries.filter((e) => e.startsWith('!')).map((e) => filesEntryMatches(e.slice(1)));
        const undeclared = paths.filter((p) =>
            !positive.some((m) => m(p)) && !ALWAYS_INCLUDED.some((rx) => rx.test(p)));
        if (undeclared.length) {
            throw new Error(`${undeclared.length} path(s) outside every declared entry: ${nameClass(undeclared)}`);
        }
        const violated = paths.filter((p) => negative.some((m) => m(p)));
        if (violated.length) {
            throw new Error(`${violated.length} path(s) match a \`!\` negation but shipped: ${nameClass(violated)}`);
        }
    });

    test('T5b every shipped web/ path has a written shipping row', () => {
        const unexplained = webFiles.filter((p) => !SHIPPING_ROWS.some((row) => row.match(p)));
        if (unexplained.length) {
            // Group by the class that has to be decided, with the negation that
            // decides it - so the failure IS the fix, not a scavenger hunt.
            const classes = new Map();
            for (const p of unexplained) {
                const parts = p.split('/');
                const cls = /\/(test|tests|__tests__)\//.test(p) ? 'web/*/test'
                    : /\/dist\//.test(p) ? 'web/*/dist'
                        : 'web/' + parts.slice(1, 3).join('/');
                classes.set(cls, (classes.get(cls) || 0) + 1);
            }
            const rows = [...classes.entries()].sort((a, b) => b[1] - a[1])
                .map(([cls, n]) => `${n}x ${cls}`).join(', ');
            throw new Error(
                `${unexplained.length} web/ path(s) ship with no decision: ${rows}. ` +
                'Each class needs either a SHIPPING_ROWS entry with its reason, or a negation in ' +
                'package.json `files` (this repo\'s artifact decision).'
            );
        }
    });

    // ---- T6: the ceiling ----
    test('T6 size ceiling: entries, unpacked bytes, packed bytes', () => {
        // 937 entries on the 0.8.6 release shape (lib 285, web 238, bin 153,
        // models 184, packs 66), 17.92 MiB unpacked / 6.17 MiB packed. The
        // entry count tracks module count, so it moves with real work, while
        // the byte ceilings below are the guard that catches a build output or
        // a binary sneaking in.
        const MAX_FILES = 1000;
        const MAX_UNPACKED = 20 * 1024 * 1024;
        const MAX_PACKED = 8 * 1024 * 1024;
        const problems = [];
        if (paths.length > MAX_FILES) problems.push(`${paths.length} entries > ${MAX_FILES}`);
        if (unpacked > MAX_UNPACKED) problems.push(`${bytes(unpacked)} unpacked > ${bytes(MAX_UNPACKED)}`);
        if (packed > MAX_PACKED) problems.push(`${bytes(packed)} packed > ${bytes(MAX_PACKED)}`);
        if (problems.length) {
            const biggest = files.slice().sort((a, b) => b.size - a.size).slice(0, 5)
                .map((f) => `${f.path} (${bytes(f.size)})`).join(', ');
            throw new Error(problems.join('; ') + '. Largest: ' + biggest);
        }
    });

    const top = files.slice().sort((a, b) => b.size - a.size).slice(0, 10);
    console.log('\n  top 10 by size:');
    for (const f of top) console.log(`    ${String(f.size).padStart(8)}  ${f.path}`);

    console.log(`\n=== npm tarball pins: ${pass} passed, ${fail} failed ===`);
    if (fail) {
        for (const f of failures) console.log('  - ' + f);
        process.exit(1);
    }
}

main();
