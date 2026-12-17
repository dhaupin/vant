#!/usr/bin/env node
/**
 * Data inventory drift check (vant#579, lane oss-trust)
 *
 * THE GAP: "what does vant collect, store and send" was answerable only by
 * reading the tree. `docs/security/data-flow.md` answers the SEND half (a
 * census test grades it). The STORE half - which file, which module writes it -
 * and the "no telemetry client" claim had no grader at all, so the page could
 * drift away from the code without a red pin.
 *
 * WHAT THIS GRADES, all against `docs/about/data-minimization.md`:
 *
 *   S0  the three tables exist (storage, credentials, destinations)
 *   S1  every storage row names a module that exists AND contains the literal
 *       text in its `evidence` column - a rename turns the page red
 *   S2  every credential row names an env var the pod actually reads
 *       (`process.env.<NAME>` in lib/ or bin/)
 *   S3  no analytics or crash-reporting client is imported in lib/, bin/ or a
 *       web app's src/ (12 vendor markers, 0 allowed)
 *   S4  every destination on the page appears in `docs/security/data-flow.md`,
 *       which the census test already grades against the call sites
 *
 * The trigger rows are `data-inventory.test.js`; each of S1-S4 has a synthetic
 * mismatch pin there, so a check that stops checking fails the test.
 *
 * Measured on this tree (2026-12-13): 10 storage rows, 9 credentials,
 * 5 destinations, 0 vendor markers.
 *
 * Run: node scripts/data-inventory.js
 *      node scripts/data-inventory.js --check   (same verdict, CI spelling)
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const PAGE = path.join(ROOT, 'docs', 'about', 'data-minimization.md');
const MAP = path.join(ROOT, 'docs', 'security', 'data-flow.md');

// Vendor markers, written as hosts or import roots so a prose word cannot trip
// them (`lib/scenario.js` says "plausible-smaller"; that is not a tracker).
const VENDOR_MARKERS = [
    'google-analytics.com', 'googletagmanager.com', 'posthog', 'mixpanel',
    'amplitude.com', 'static.amplitude', '@sentry', 'sentry.io',
    'segment.io', 'segment.com/analytics', 'plausible.io', 'hotjar.com',
    'fullstory.com', 'umami.is'
];

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.svelte-kit']);

// ---------------------------------------------------------------------------
// Reading the page
// ---------------------------------------------------------------------------

function parseTables(md) {
    const lines = md.split(/\r?\n/);
    const tables = [];
    let cur = null;
    for (const line of lines) {
        const t = line.trim();
        if (!t.startsWith('|')) { cur = null; continue; }
        const cells = t.slice(1, t.endsWith('|') ? -1 : undefined).split('|').map((c) => c.trim());
        if (!cur) { cur = { header: cells, rows: [] }; tables.push(cur); continue; }
        if (cells.every((c) => /^:?-{2,}:?$/.test(c))) continue;   // separator
        cur.rows.push(cells);
    }
    return tables;
}

function clean(cell) {
    return String(cell || '').replace(/`/g, '').trim();
}

function findTable(tables, required) {
    return tables.find((t) => required.every((h) => t.header.some((c) => clean(c).toLowerCase() === h)));
}

function column(table, name) {
    return table.header.findIndex((c) => clean(c).toLowerCase() === name);
}

/** `lib/brain.js` -> absolute path, or null when the cell is not a module. */
function modulePath(cell) {
    const raw = clean(cell);
    if (!/^[a-z0-9_./-]+\.(js|mjs|cjs)$/i.test(raw)) return null;
    return path.join(ROOT, raw);
}

// ---------------------------------------------------------------------------
// Scanning the tree
// ---------------------------------------------------------------------------

function walk(dir, out) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_e) { return out; }
    for (const ent of entries) {
        if (SKIP_DIRS.has(ent.name)) continue;
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) walk(full, out);
        else if (/\.(js|mjs|cjs|ts|tsx|jsx|svelte)$/.test(ent.name)) out.push(full);
    }
    return out;
}

function codeRoots(root) {
    const roots = [path.join(root, 'lib'), path.join(root, 'bin')];
    const web = path.join(root, 'web');
    let apps = [];
    try { apps = fs.readdirSync(web, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name); } catch (_e) { /* no web dir */ }
    for (const app of apps) roots.push(path.join(web, app, 'src'));
    return roots;
}

function scanCode(root) {
    const files = [];
    for (const dir of codeRoots(root)) walk(dir, files);
    const sources = [];
    const vendors = [];
    for (const file of files) {
        const src = fs.readFileSync(file, 'utf8');
        sources.push({ file, src });
        const low = src.toLowerCase();
        for (const marker of VENDOR_MARKERS) {
            if (low.includes(marker)) {
                const line = src.split(/\r?\n/).findIndex((l) => l.toLowerCase().includes(marker)) + 1;
                vendors.push({ file: path.relative(root, file), line, marker });
            }
        }
    }
    return { files, sources, vendors };
}

// ---------------------------------------------------------------------------
// The checks
// ---------------------------------------------------------------------------

function check(options = {}) {
    const root = options.root || ROOT;
    const pagePath = options.pagePath || PAGE;
    const mapPath = options.mapPath || MAP;

    const failures = [];
    const stats = { storageRows: 0, credentials: 0, destinations: 0, filesScanned: 0, vendors: 0, owners: 0 };

    if (!fs.existsSync(pagePath)) {
        return { ok: false, failures: [`page not found: ${pagePath}`], stats };
    }
    const md = fs.readFileSync(pagePath, 'utf8');
    const tables = parseTables(md);

    // S0 - the three tables exist.
    const storage = findTable(tables, ['path', 'holds', 'written by', 'evidence']);
    const creds = findTable(tables, ['env var', 'what it is for', 'destination']);
    const dests = findTable(tables, ['destination', 'what can travel', 'default']);
    if (!storage) failures.push('S0: no storage table (columns: Path | Holds | Written by | Evidence)');
    if (!creds) failures.push('S0: no credentials table (columns: Env var | What it is for | Destination)');
    if (!dests) failures.push('S0: no destinations table (columns: Destination | What can travel | Default)');

    const code = scanCode(root);
    stats.filesScanned = code.files.length;
    stats.vendors = code.vendors.length;

    // S1 - a storage row's owner module exists and carries its evidence token.
    if (storage) {
        const ownerCol = column(storage, 'written by');
        const evCol = column(storage, 'evidence');
        for (const row of storage.rows) {
            stats.storageRows += 1;
            const owner = modulePath(row[ownerCol]);
            const evidence = clean(row[evCol]);
            const label = clean(row[column(storage, 'path')]);
            if (!owner || !fs.existsSync(owner)) {
                failures.push(`S1: ${label} names no module that exists (${clean(row[ownerCol])})`);
                continue;
            }
            stats.owners += 1;
            if (!evidence) { failures.push(`S1: ${label} has no evidence token`); continue; }
            if (!fs.readFileSync(owner, 'utf8').includes(evidence)) {
                failures.push(`S1: ${label} claims "${evidence}" in ${clean(row[ownerCol])}, which does not contain it`);
            }
        }
        if (stats.storageRows === 0) failures.push('S1: the storage table has no rows');
    }

    // S2 - every credential is an env var the pod reads.
    if (creds) {
        const envCol = column(creds, 'env var');
        for (const row of creds.rows) {
            const name = clean(row[envCol]);
            stats.credentials += 1;
            if (!/^[A-Z][A-Z0-9_]{2,}$/.test(name)) {
                failures.push(`S2: "${name}" is not an env var name`);
                continue;
            }
            const needle = `process.env.${name}`;
            const found = code.sources.some((s) => s.src.includes(needle))
                || code.sources.some((s) => s.src.includes('process.env[') && s.src.includes(`'${name}'`));
            if (!found) failures.push(`S2: ${name} is listed, but no module reads ${needle}`);
        }
        if (stats.credentials === 0) failures.push('S2: the credentials table has no rows');
    }

    // S3 - no analytics or crash-reporting client in the pod or a web app.
    for (const v of code.vendors) failures.push(`S3: ${v.file}:${v.line} imports or names "${v.marker}"`);

    // S4 - destinations are a subset of the data-flow map.
    if (dests) {
        let map = '';
        try { map = fs.readFileSync(mapPath, 'utf8'); } catch (_e) { failures.push(`S4: map not found: ${mapPath}`); }
        const destCol = column(dests, 'destination');
        for (const row of dests.rows) {
            const cell = clean(row[destCol]);
            stats.destinations += 1;
            const hosts = cell.match(/[a-z0-9-]+(?:\.[a-z0-9-]+)+/gi) || [];
            if (hosts.length === 0) {
                failures.push(`S4: "${cell}" names no host, so it cannot be graded against the map`);
                continue;
            }
            for (const host of hosts) {
                if (!map.includes(host)) failures.push(`S4: ${host} is not in docs/security/data-flow.md`);
            }
        }
        if (stats.destinations === 0) failures.push('S4: the destinations table has no rows');
    }

    return { ok: failures.length === 0, failures, stats };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function main(argv) {
    const checkMode = argv.includes('--check');
    const result = check();
    for (const f of result.failures) console.error('FAIL ' + f);
    const s = result.stats;
    console.log(`${result.ok ? 'PASS' : 'FAIL'} data-inventory${checkMode ? ' (--check)' : ''}: ` +
        `${s.storageRows} storage rows, ${s.owners} owner modules, ${s.credentials} credentials, ` +
        `${s.destinations} destinations, ${s.vendors} vendor markers, ${s.filesScanned} files scanned`);
    if (!result.ok) {
        console.error(`${result.failures.length} failure(s)`);
        process.exitCode = 1;
    }
    return result;
}

module.exports = { check, parseTables, VENDOR_MARKERS };

if (require.main === module) main(process.argv.slice(2));
