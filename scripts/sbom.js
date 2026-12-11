#!/usr/bin/env node
/**
 * sbom.js — a machine-readable inventory of what this build actually resolves
 * (vant#538).
 *
 * WHY: the repo already answers "which licence does each package carry"
 * (`scripts/gen-attributions.js` → `NOTICE.md`) and "may this dependency be
 * declared at all" (`scripts/audit-deps.js`). It could not answer the question a
 * consumer's scanner asks: *what is in this artifact, in a form a vulnerability
 * feed can match*. A CycloneDX document is that form — a purl per package, a
 * licence expression, and the dependency graph, so a CVE for a transitive
 * package can be traced to the thing this repo ships.
 *
 * SOURCE OF TRUTH: `package-lock.json` (lockfileVersion 3). npm records each
 * resolved package's version, licence and declared dependencies there, so this
 * document cannot disagree with what `npm ci` installs. `node_modules` is read
 * only to answer one question the lock cannot: is the package actually on disk
 * (an installed tree can be partial, and a fresh clone has none). Nothing here
 * guesses a licence: a value that is not an SPDX id becomes `NOASSERTION`, is
 * COUNTED, and is printed — never invented, never silently dropped.
 *
 * DETERMINISM: the same tree produces the same bytes. Components are sorted by
 * bom-ref, no timestamp is emitted (CycloneDX allows `metadata.timestamp` and
 * a clock in an artifact that is compared between builds is a drift machine),
 * and the serial number is derived from the document's own content, so a
 * changed version changes the serial and an unchanged tree does not.
 *
 * MODES
 *   node scripts/sbom.js                          # human summary
 *   node scripts/sbom.js --json                   # the document on stdout
 *   node scripts/sbom.js --out .github/sbom/vant-os.cdx.json
 *   node scripts/sbom.js --check                  # fail when the committed copy drifted
 *   node scripts/sbom.js --root <dir> --lock <p>  # grade another tree (tests use this)
 *
 * EXIT: 0 clean · 1 a package it cannot identify, or a stale `--check` copy ·
 *       2 a tool fault (unreadable lock, unwritable output).
 *
 * WHAT IT CANNOT SEE (stated, not papered over):
 *   - the contents of a tarball beyond the lockfile: a package that ships a
 *     vendored copy of another library is one component here, not two;
 *   - native/system libraries a package links to (`node-gyp` builds, `libc`);
 *   - whether a licence is COMPATIBLE with MIT, only which licence is declared;
 *   - the `web/*` flavours, which are their own installs with their own
 *     lockfiles (the one-way boundary: this document describes the pod).
 */

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const LOCK_VERSION = 3;
const SPEC_VERSION = '1.5';
const NOASSERTION = 'NOASSERTION';
const DEFAULT_OUT = path.join(ROOT, '.github', 'sbom', 'vant-os.cdx.json');

/** A lock value that names a file instead of granting anything. */
const NOT_AN_ID = /^(see license|unlicensed|proprietary|none)/i;
const SPDX_LIKE = /^[A-Za-z0-9.+-]+$/;

/** Split a lock key into a package name and the path Node resolves from. */
function keyParts(key) {
    const marker = 'node_modules/';
    const at = key.lastIndexOf(marker);
    if (at === -1) return { name: key, dir: '' };
    return { name: key.slice(at + marker.length), dir: key };
}

function purlOf(name, version) {
    if (!name || !version) return null;
    // A scoped name keeps its slash in a purl but its '@' is percent-encoded:
    // pkg:npm/%40babel/core@7.24.0. A bare '@' there is parsed as the version
    // separator by every purl consumer.
    const body = name.replace(/^@/, '%40');
    return 'pkg:npm/' + body + '@' + encodeURIComponent(version);
}

/**
 * Resolve `depName` the way Node does: the package's own node_modules first,
 * then each ancestor's.
 */
function resolveFrom(packages, fromKey, depName) {
    let base = fromKey;
    for (;;) {
        const candidate = (base ? base + '/' : '') + 'node_modules/' + depName;
        if (packages[candidate]) return candidate;
        const cut = base.lastIndexOf('/node_modules/');
        if (cut === -1) {
            base = '';
            if (packages['node_modules/' + depName]) return 'node_modules/' + depName;
            return null;
        }
        base = base.slice(0, cut);
    }
}

/** A deterministic uuid-shaped serial number derived from the body. */
function serialFor(body) {
    const hex = crypto.createHash('sha256').update(body).digest('hex');
    const s = hex.slice(0, 32).split('');
    s[12] = '5';                                    // version 5 (name-based shape)
    s[16] = '89ab'[parseInt(hex[16], 16) % 4];      // RFC 4122 variant
    const h = s.join('');
    return 'urn:uuid:' + [h.slice(0, 8), h.slice(8, 12), h.slice(12, 16), h.slice(16, 20), h.slice(20)].join('-');
}

function licenceFor(raw) {
    const value = typeof raw === 'string' ? raw.trim() : '';
    if (!value) return { expression: NOASSERTION, why: 'the lock records no license field' };
    if (NOT_AN_ID.test(value) || !SPDX_LIKE.test(value)) {
        return { expression: NOASSERTION, why: 'the lock value is a pointer, not an SPDX id: ' + value };
    }
    return { expression: value, why: null };
}

/**
 * Build the document. Pure: reads only the lock object and (optionally) the
 * tree on disk, never a clock.
 *
 * @param {object} lock      parsed package-lock.json
 * @param {object} opts      { root, readDir } — `readDir` lets a test prove the
 *                           installed-tree check without writing node_modules
 * @returns {{bom: object, problems: Array, stats: object}}
 */
function build(lock, opts = {}) {
    const packages = lock && lock.packages;
    if (!packages || typeof packages !== 'object') {
        throw new Error('package-lock.json has no `packages` map (lockfileVersion 3 is required)');
    }
    if (lock.lockfileVersion !== undefined && lock.lockfileVersion !== LOCK_VERSION) {
        throw new Error('package-lock.json is lockfileVersion ' + lock.lockfileVersion
            + ', not ' + LOCK_VERSION + ': `packages` is not the authoritative map there');
    }
    const root = opts.root || ROOT;
    const readDir = opts.readDir || ((p) => { try { return fs.statSync(p).isDirectory(); } catch (_e) { return false; } });

    const problems = [];
    const unknownLicences = [];
    const byRef = new Map();          // purl -> component (dedupes nested copies)
    const keyToRef = new Map();       // lock key -> purl
    const entries = Object.keys(packages).filter((k) => k !== '');
    let installed = 0;
    let devOnly = 0;

    for (const key of entries) {
        const pkg = packages[key] || {};
        const { name } = keyParts(key);
        const version = pkg.version || '';
        const purl = purlOf(name, version);
        if (!purl) {
            problems.push({ key, name: name || '(none)', version: version || '(none)',
                why: 'the lock entry has no ' + (name ? 'version' : 'name') + ', so it cannot be matched by a vulnerability feed' });
            continue;
        }
        keyToRef.set(key, purl);
        if (byRef.has(purl)) continue;                       // a nested duplicate: one identity

        const lic = licenceFor(pkg.license);
        if (lic.expression === NOASSERTION) unknownLicences.push({ name, version, why: lic.why });

        const isDev = pkg.dev === true;
        if (isDev) devOnly++;
        const onDisk = readDir(path.join(root, key));
        if (onDisk) installed++;
        const component = {
            type: 'library',
            'bom-ref': purl,
            group: name.startsWith('@') ? name.slice(0, name.indexOf('/')) : undefined,
            name: name.startsWith('@') ? name.slice(name.indexOf('/') + 1) : name,
            version: version,
            purl: purl,
            scope: isDev ? 'excluded' : (pkg.optional === true ? 'optional' : 'required'),
            licenses: lic.expression === NOASSERTION
                ? [{ license: { name: NOASSERTION } }]
                : [{ license: { id: lic.expression } }],
            properties: [
                { name: 'vant:installed', value: onDisk ? 'true' : 'false' },
                { name: 'vant:resolved', value: 'package-lock.json' }
            ]
        };
        if (component.group === undefined) delete component.group;
        byRef.set(purl, component);
    }

    // The dependency graph. Node's resolution order, so a nested duplicate keeps
    // its own identity instead of pointing at its parent's copy.
    const dependencies = [];
    const edges = (fromKey, fromRef) => {
        const pkg = packages[fromKey] || {};
        const declared = Object.assign({}, pkg.dependencies || {});
        const dependsOn = new Set();
        for (const depName of Object.keys(declared).sort()) {
            const target = resolveFrom(packages, fromKey, depName);
            const ref = target ? keyToRef.get(target) : null;
            if (ref) dependsOn.add(ref);
        }
        if (fromRef) dependencies.push({ ref: fromRef, dependsOn: [...dependsOn].sort() });
        return [...dependsOn].sort();
    };

    const rootPkg = packages[''] || {};
    const rootName = rootPkg.name || (lock.name || 'vant-os');
    const rootVersion = rootPkg.version || (lock.version || '0.0.0');
    const rootRef = purlOf(rootName, rootVersion);
    const directRefs = edges('', null);
    const rootLic = licenceFor(rootPkg.license);

    for (const key of entries) {
        const ref = keyToRef.get(key);
        if (ref) edges(key, ref);
    }
    // One row per ref (a nested duplicate was already folded for components, but
    // the first key seen owns the row; a later key's edges are identical by purl).
    const seenDeps = new Set();
    const dedupedDeps = dependencies.filter((d) => {
        if (seenDeps.has(d.ref)) return false;
        seenDeps.add(d.ref);
        return true;
    }).sort((a, b) => (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0));

    const components = [...byRef.values()].sort((a, b) => (a['bom-ref'] < b['bom-ref'] ? -1 : a['bom-ref'] > b['bom-ref'] ? 1 : 0));

    const metadata = {
        tools: [{ vendor: 'vant', name: 'scripts/sbom.js', version: '1' }],
        component: {
            type: 'application',
            'bom-ref': rootRef,
            name: rootName,
            version: rootVersion,
            purl: rootRef,
            licenses: rootLic.expression === NOASSERTION
                ? [{ license: { name: NOASSERTION } }]
                : [{ license: { id: rootLic.expression } }]
        },
        properties: [
            { name: 'vant:source', value: 'package-lock.json' },
            { name: 'vant:lockfileVersion', value: String(lock.lockfileVersion) },
            { name: 'vant:components', value: String(components.length) },
            { name: 'vant:lockEntries', value: String(entries.length) },
            { name: 'vant:installed', value: String(installed) },
            { name: 'vant:noassertion', value: String(unknownLicences.length) }
        ]
    };

    const body = {
        bomFormat: 'CycloneDX',
        specVersion: SPEC_VERSION,
        version: 1,
        metadata,
        components,
        dependencies: [{ ref: rootRef, dependsOn: directRefs }].concat(dedupedDeps)
    };
    const serial = serialFor(JSON.stringify(body));
    const bom = {
        bomFormat: body.bomFormat,
        specVersion: body.specVersion,
        serialNumber: serial,
        version: body.version,
        metadata: body.metadata,
        components: body.components,
        dependencies: body.dependencies
    };

    return {
        bom,
        problems,
        stats: {
            components: components.length,
            lockEntries: entries.length,
            folded: entries.length - components.length - problems.length,
            installed,
            devOnly,
            noassertion: unknownLicences.length,
            dependencies: dedupedDeps.length,
            edges: dedupedDeps.reduce((n, d) => n + d.dependsOn.length, 0),
            unknownLicences
        }
    };
}

/** The document as bytes: sorted, two-space JSON, one trailing newline. */
function render(result) {
    return JSON.stringify(result.bom, null, 2) + '\n';
}

function readJson(file) {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function opt(args, name) {
    const i = args.indexOf(name);
    return i === -1 ? null : (args[i + 1] || null);
}

function main(argv) {
    const args = argv.slice(2);
    const rootArg = opt(args, '--root');
    const root = rootArg ? path.resolve(rootArg) : ROOT;
    const lockPath = opt(args, '--lock') ? path.resolve(opt(args, '--lock')) : path.join(root, 'package-lock.json');
    const outPath = opt(args, '--out') ? path.resolve(opt(args, '--out')) : DEFAULT_OUT;

    let lock;
    try {
        lock = readJson(lockPath);
    } catch (e) {
        console.error('sbom: cannot read ' + lockPath + ': ' + e.message);
        return 2;
    }

    let result;
    try {
        result = build(lock, { root });
    } catch (e) {
        console.error('sbom: ' + e.message);
        return 2;
    }
    const text = render(result);
    const { stats } = result;

    if (args.includes('--json')) {
        process.stdout.write(text);
        return result.problems.length ? 1 : 0;
    }

    if (args.includes('--check')) {
        let committed;
        try {
            committed = fs.readFileSync(outPath, 'utf8');
        } catch (_e) {
            console.error('sbom: ' + outPath + ' is missing - run "node scripts/sbom.js --out ' + path.relative(root, outPath) + '"');
            return 1;
        }
        if (committed === text) {
            console.log('SBOM: PASS (' + stats.components + ' components match ' + path.relative(root, outPath) + ')');
            return result.problems.length ? 1 : 0;
        }
        const a = committed.split('\n');
        const b = text.split('\n');
        let line = 0;
        while (line < a.length && line < b.length && a[line] === b[line]) line++;
        console.error('sbom: ' + path.relative(root, outPath) + ' is STALE (first drift at line ' + (line + 1) + ')');
        console.error('  committed: ' + JSON.stringify(a[line] || '(missing)'));
        console.error('  fresh:     ' + JSON.stringify(b[line] || '(missing)'));
        console.error('  fix: regenerate with the command above and commit the result');
        return 1;
    }

    if (opt(args, '--out') || args.indexOf('--out') === 0) {
        try {
            fs.mkdirSync(path.dirname(outPath), { recursive: true });
            fs.writeFileSync(outPath, text);
        } catch (e) {
            console.error('sbom: cannot write ' + outPath + ': ' + e.message);
            return 2;
        }
        console.log('sbom: wrote ' + path.relative(process.cwd(), outPath) + ' ('
            + stats.components + ' components, ' + stats.edges + ' edges)');
    } else {
        console.log('\nSBOM: CycloneDX ' + SPEC_VERSION + ' for ' + result.bom.metadata.component.name
            + '@' + result.bom.metadata.component.version + '\n');
        console.log('  components      ' + stats.components + ' (' + stats.lockEntries + ' lock entries, '
            + stats.folded + ' nested duplicate(s) folded)');
        console.log('  installed       ' + stats.installed + '/' + stats.components + ' found in node_modules');
        console.log('  dev-only        ' + stats.devOnly + ' marked scope:excluded');
        console.log('  graph           ' + stats.edges + ' edges over ' + stats.dependencies + ' nodes');
        console.log('  serial          ' + result.bom.serialNumber);
        if (stats.noassertion) {
            console.log('\n  NOASSERTION licenses (' + stats.noassertion + ', counted - not invented):');
            for (const u of stats.unknownLicences) console.log('  · ' + u.name + '@' + u.version + ' - ' + u.why);
        }
        for (const p of result.problems) {
            console.log('  ✗ ' + p.key + ' (' + p.name + '@' + p.version + '): ' + p.why);
        }
        console.log('');
    }
    return result.problems.length ? 1 : 0;
}

module.exports = { build, render, purlOf, keyParts, resolveFrom, serialFor, licenceFor, NOASSERTION };

if (require.main === module) {
    process.exit(main(process.argv));
}
