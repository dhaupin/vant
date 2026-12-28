#!/usr/bin/env node
'use strict';

/**
 * Bounds scan: a module-level collection that grows with traffic and never
 * evicts is a leak that only shows up as memory.
 *
 * The bug class is the one vant#619 names: caches, queues and logs that grow
 * without a documented bound or an eviction metric. A `Map` in a hot path with
 * no cap is invisible in a test (it passes) and invisible in a short run; it
 * shows up as memory after a day of traffic, and the operator has no number to
 * look at. `lib/traveler.js` caps its ciphertext at 512KB and `lib/stream.js`
 * shards at 90K chars - this scan asks the same question of every collection
 * that a caller can add to.
 *
 *   node scripts/scan-bounds.js                  # human output, exit 1 on a finding
 *   node scripts/scan-bounds.js --json           # machine output
 *   node scripts/scan-bounds.js --target <dir>   # scan another tree
 *   node scripts/scan-bounds.js --dir <d>        # change the scanned dirs (default lib)
 *
 * What it looks at
 *   Module-level containers only (`const X = new Map()`, `new Set()`, `[]`,
 *   `Object.create(null)` at column 0). An instance field (`this._cache`) lives
 *   and dies with its object, so the object's lifetime is the bound - that is a
 *   different question and this scan does not answer it silently.
 *
 * How a container proves it is bounded (any one, evidence printed)
 *   cap        `X.size >= MAX`, `X.length > cap`, `Math.min(cap, X.size)`
 *   evict      `X.delete(` / `X.clear(` anywhere in the file
 *   weak       `WeakMap` / `WeakSet` - the collector IS the bound
 *   fixed-key  every write keys on a string literal or a CONST, so the domain
 *              is the code's own set, not the caller's
 *   register   every write sits inside a registration function
 *              (`register*`, `add*`, `install*`, `define*`, `wire*`, ...): the
 *              set is what the tree registered, not what a request asked for
 *
 * Everything else is a FINDING until the ALLOW ledger says otherwise. A ledger
 * row is a decision, not a silence:
 *   decision 'ok'   the key domain is finite in this install (name the domain)
 *   decision 'gap'  it genuinely grows - reported on every run, cap named
 * A row that matches nothing fails (a stale blessing), and a new unbounded
 * collection fails the tree.
 */

const fs = require('fs');
const path = require('path');

const DECL = /^(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(new\s+(Map|Set|WeakMap|WeakSet)\s*\(|\[\s*\]|Object\.create\(null\))/;

// A write is a keyed set, an append, or an indexed assignment. Reads never count.
const WRITE_METHODS = '(?:set|add|push|unshift)';

// Registration verbs: the function that writes defines a code-owned set.
const REGISTER = /^(?:register|add|install|define|wire|attach|mount|provide|bind|use|on)/i;

// Control-flow words that are not function names.
const CONTROL = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'else', 'do', 'try', 'function', 'with']);

/** Strip strings and trailing line comments so brace counting is honest. */
function strip(line) {
    return line
        .replace(/(['"`])(?:\\.|(?!\1)[^\\])*\1/g, '""')
        .replace(/\/\/.*$/, '')
        .replace(/\/\*.*?\*\//g, '');
}

/**
 * The function that encloses line `i`, walked back by brace balance: from the
 * line, count `}` as closing and `{` as opening; when the balance goes
 * negative we crossed the block's opening brace, and the header sits on that
 * line (same-line `name(args) {`) or the line above (`function name(...)`).
 * Returns null for a top-level statement.
 */
function enclosingFunction(lines, i, col) {
    // A one-line body (`function registerMethod(name, fn) { X.set(name, fn); }`)
    // never crosses a brace in the backward walk: the block opens and closes to
    // the LEFT of the write. Check the prefix before the write first.
    if (col != null) {
        const prefix = strip(lines[i]).slice(0, col).trimEnd();
        if (prefix.endsWith('{')) {
            const head = prefix.slice(0, -1);
            const m = /function\s+([A-Za-z_$][\w$]*)/.exec(head)
                || /([A-Za-z_$][\w$]*)\s*\([^()]*\)\s*(?::\s*[^{]+)?\s*$/.exec(head);
            if (m && !CONTROL.has(m[1])) return m[1];
        }
    }
    let depth = 0;
    for (let j = i; j >= 0; j--) {
        const text = strip(lines[j]);
        for (let k = text.length - 1; k >= 0; k--) {
            if (text[k] === '}') { depth++; continue; }
            if (text[k] !== '{') continue;
            if (depth > 0) { depth--; continue; }
            const candidates = [text, strip(lines[j - 1] || '')];
            for (const candidate of candidates) {
                let m = /function\s+([A-Za-z_$][\w$]*)/.exec(candidate);
                if (m) return m[1];
                m = /([A-Za-z_$][\w$]*)\s*\([^()]*\)\s*(?::\s*[^{]+)?\{\s*$/.exec(candidate);
                if (m && !CONTROL.has(m[1])) return m[1];
                m = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/.exec(candidate);
                if (m) return m[1];
            }
            return null;
        }
    }
    return null;
}

/**
 * Reviewed decisions, keyed by file + container name (not by line, so a shifted
 * line does not resurrect a decision). Every row MUST match a live unbounded
 * container: a stale row fails.
 *
 *   'ok'   the key domain is finite in this install - the reason names it
 *   'gap'  it really grows - printed on every run, and the reason names the cap
 *          the fix should add
 */
const ALLOW = [
    // ---- keyed by a value the install owns: a brain, a bus, a language
    { file: 'lib/audit.js', name: '_auditStores', decision: 'ok', why: 'one store per brain path; the key is the install brain set, not a caller id' },
    { file: 'lib/brain-lock.js', name: '_brainLocks', decision: 'ok', why: 'one lock per brain key; the brain set is finite and the map is the lock registry' },
    { file: 'lib/brain.js', name: '_seenStateFaults', decision: 'ok', why: 'one row per schema fault kind; keys are fault codes written by the tree' },
    { file: 'lib/canvas.js', name: '_canvasStores', decision: 'ok', why: 'keyed by isPublic - two keys, the boolean is the whole domain' },
    { file: 'lib/compute.js', name: '_connectors', decision: 'ok', why: 'one connector per language the tree ships; the key is a language name' },
    { file: 'lib/config.js', name: '_flags', decision: 'ok', why: 'flag names are code and test literals; a flag the tree never names is never set' },
    { file: 'lib/config.js', name: '_brainConfigs', decision: 'ok', why: 'one parsed config per brain; the brain set bounds it' },
    { file: 'lib/brain.js', name: '_brainFrameworkConfigs', decision: 'ok', why: 'one config per brain name; the brain set bounds it' },
    { file: 'lib/branch.js', name: '_brainBranchConfigs', decision: 'ok', why: 'one config per brain name; the brain set bounds it' },
    { file: 'lib/compute.js', name: '_brainComputeConfigs', decision: 'ok', why: 'one config per brain name; the brain set bounds it' },
    { file: 'lib/consciousness.js', name: '_brainConsciousnessConfigs', decision: 'ok', why: 'one config per brain name; the brain set bounds it' },
    { file: 'lib/docs.js', name: '_brainDocsConfigs', decision: 'ok', why: 'one config per brain name; the brain set bounds it' },
    { file: 'lib/governance.js', name: '_brainGovernanceConfigs', decision: 'ok', why: 'one config per brain name; the brain set bounds it' },
    { file: 'lib/legal.js', name: '_brainLegalConfigs', decision: 'ok', why: 'one config per brain name; the brain set bounds it' },
    { file: 'lib/theme.js', name: '_brainThemeConfigs', decision: 'ok', why: 'one config per brain name; the brain set bounds it' },
    { file: 'lib/zen.js', name: '_brainZenConfigs', decision: 'ok', why: 'one config per brain name; the brain set bounds it' },
    { file: 'lib/qos.js', name: '_rateWarnLast', decision: 'ok', why: 'one timestamp per throttle kind (a warn family name written by lib/qos.js), so the domain is the code\'s own set' },
    { file: 'lib/succession.js', name: '_seenFaults', decision: 'ok', why: 'one row per succession fault key; keys are fault codes written by the tree' },
    { file: 'lib/context.js', name: '_cacheState', decision: 'ok', why: 'one cache state per brain name; bounded by the brain set' },
    { file: 'lib/escrow.js', name: '_corruptEvidenceWritten', decision: 'ok', why: 'one row per store key, and the row exists to write ONE evidence file per corruption' },
    { file: 'lib/network.js', name: '_networkConfigOverrides', decision: 'ok', why: 'keys come from the fixed _NETWORK_CONFIG_DEFAULTS set (7 network config fields), not caller input' },
    { file: 'lib/vaf.js', name: '_vafConfigValues', decision: 'ok', why: 'keys come from the fixed _vafConfigSpecs set (8 VAF limit fields), not caller input' },
    { file: 'lib/vaf.js', name: '_vafConfigOverrides', decision: 'ok', why: 'keys come from the fixed _vafConfigSpecs set (8 VAF limit fields), not caller input' },
    { file: 'lib/prune.js', name: '_stores', decision: 'ok', why: 'one storage handle per base path; the path set is the install layout' },
    { file: 'lib/sidecar.js', name: '_builtBins', decision: 'ok', why: 'one entry per language and source dir; both come from the tree' },
    { file: 'lib/storage/shared.js', name: '_storeMetrics', decision: 'ok', why: 'one metrics row per base path; the path set is the install layout' },
    { file: 'lib/stream.js', name: '_watchers', decision: 'ok', why: 'one watcher set per stream event name; names are literals in lib/stream.js' },
    { file: 'lib/agora-sync.js', name: '_reapState', decision: 'ok', why: 'one timestamp per bus label; the bus set is the install mesh config' },
    { file: 'lib/teams.js', name: '_teamRateLimit', decision: 'ok', why: 'three bucket keys survive round 60 (org:create, dept:create, team:create); fixed by construction' },
    { file: 'lib/consensus.js', name: '_rateLimit', decision: 'ok', why: 'one window per agent id, reset in place; the key set is the install agents' },
    { file: 'lib/agents/internal.js', name: '_spawnRateLimit', decision: 'ok', why: 'one window per agent identifier, reset in place; the key set is the install agents' },
    { file: 'lib/agents/internal.js', name: '_seenIds', decision: 'ok', why: 'a tombstone set BY DESIGN: a killed or pruned id must stay seen or adoption resurrects it (comment at lib/agents/internal.js:217)' },
    { file: 'lib/mcp.js', name: '_methods', decision: 'ok', why: 'the MCP tool registry: one row per method the tree defines, written at wire time' },
    { file: 'lib/rules.js', name: '_grantLedger', decision: 'ok', why: 'one row per grant record; the ledger IS the durable record, and its size is the grant history' },
    { file: 'lib/webhooks.js', name: 'replaySeen', decision: 'ok', why: 'keyed by ROUTE name (not by request), so the domain is the registered routes' },

    // ---- REAL GAPS: reported on every run until a cap lands
];

function listJsFiles(target, dirs) {
    const out = [];
    const walk = (dir) => {
        let entries;
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_e) { return; }
        for (const e of entries) {
            const full = path.join(dir, e.name);
            if (e.isDirectory()) { walk(full); continue; }
            if (e.name.endsWith('.js')) out.push(full);
        }
    };
    for (const d of dirs) walk(path.join(target, d));
    return out.sort();
}

/** Vendored files this repo copies in (integrity pinned in VENDOR.json). */
function vendoredFiles(target) {
    try {
        const manifest = JSON.parse(fs.readFileSync(path.join(target, 'lib', 'vendor', 'mycelium', 'VENDOR.json'), 'utf8'));
        return new Set((manifest.files || []).map((row) =>
            path.relative(target, path.resolve(target, 'lib', 'vendor', 'mycelium', row.local)).split(path.sep).join('/')));
    } catch (_e) {
        return new Set();
    }
}

/** `X.size >= n` / `X.length > n` / `Math.min(n, X.size)` / `X.delete(` */
function boundEvidence(name) {
    const n = name.replace(/\$/g, '\\$');
    return new RegExp(
        '\\b' + n + '\\s*\\.\\s*(?:size|length)\\s*(?:>=|>|<|<=)\\s*[\\w.]+'
        + '|Math\\.(?:min|max)\\([^)]*\\b' + n + '\\s*\\.\\s*(?:size|length)'
        + '|\\b' + n + '\\s*\\.\\s*(?:delete|clear)\\s*\\('
    );
}

/** A key is fixed when every write's first argument is a literal or a CONST. */
function fixedKey(arg) {
    const a = String(arg || '').trim();
    if (!a) return false;
    if (/^""$/.test(a)) return true;                          // stripped string
    if (/^(['"`])[^]*\1$/.test(a)) return true;               // raw literal
    if (/^[A-Z_][A-Z0-9_]*$/.test(a)) return true;            // a module CONST
    return false;
}

/**
 * Scan source text. Pure: no fs, no process - the test drives this directly.
 * @returns {Array<object>} one record per module-level container that is written
 */
function scanText(text) {
    const lines = text.split('\n');
    const out = [];
    for (let i = 0; i < lines.length; i++) {
        const m = DECL.exec(lines[i]);
        if (!m) continue;
        const name = m[1];
        const kind = m[2].startsWith('new') ? m[3] : (m[2].startsWith('Object.create') ? 'map' : 'array');
        const n = name.replace(/\$/g, '\\$');
        const setRe = new RegExp('\\b' + n + '\\s*\\.\\s*' + WRITE_METHODS + '\\s*\\(\\s*([^,)]*)');
        const idxRe = new RegExp('\\b' + n + '\\s*\\[\\s*([^\\]]+)\\]\\s*=[^=]');
        const bound = boundEvidence(name);
        const writes = [];
        let boundLine = 0;
        for (let j = 0; j < lines.length; j++) {
            if (/^\s*(\*|\/\/)/.test(lines[j])) continue;
            const t = strip(lines[j]);
            let hit = setRe.exec(t);
            if (hit) writes.push({ line: j + 1, arg: hit[1].trim(), fn: enclosingFunction(lines, j, hit.index) });
            else if ((hit = idxRe.exec(t))) writes.push({ line: j + 1, arg: hit[1].trim(), fn: enclosingFunction(lines, j, hit.index) });
            if (!boundLine && bound.test(t)) boundLine = j + 1;
        }
        if (!writes.length) continue;                          // never written: nothing can grow
        let verdict = null;
        let evidence = '';
        if (kind === 'WeakMap' || kind === 'WeakSet') {
            verdict = 'weak'; evidence = 'the collector is the bound';
        } else if (boundLine) {
            verdict = 'bounded'; evidence = 'line ' + boundLine;
        } else if (writes.every((w) => fixedKey(w.arg))) {
            verdict = 'fixed-key'; evidence = 'every key is a literal or a CONST';
        } else if (writes.every((w) => w.fn && REGISTER.test(w.fn.replace(/^_/, '')))) {
            verdict = 'register'; evidence = 'written by ' + [...new Set(writes.map((w) => w.fn))].join(', ');
        }
        out.push({
            name,
            kind,
            line: i + 1,
            writes: writes.length,
            firstWrite: writes[0].line,
            functions: [...new Set(writes.map((w) => w.fn || '(top level)'))],
            verdict,
            evidence
        });
    }
    return out;
}

function allowFor(file, name) {
    return ALLOW.find((a) => a.file === file && a.name === name) || null;
}

function scan(target = path.resolve(__dirname, '..'), dirs = ['lib']) {
    const vendored = vendoredFiles(target);
    const findings = [];
    const allowed = [];
    const bounded = [];
    for (const abs of listJsFiles(target, dirs)) {
        const file = path.relative(target, abs).split(path.sep).join('/');
        if (file.startsWith('lib/vendor/')) continue;         // a copied body, pinned by hash
        if (vendored.has(file)) continue;
        let text;
        try { text = fs.readFileSync(abs, 'utf8'); } catch (_e) { continue; }
        for (const rec of scanText(text)) {
            if (rec.verdict) { bounded.push({ file, ...rec }); continue; }
            const entry = allowFor(file, rec.name);
            const row = { file, ...rec, decision: entry ? entry.decision : null, why: entry ? entry.why : null };
            (entry ? allowed : findings).push(row);
        }
    }
    return { findings, allowed, bounded };
}

function staleAllowEntries(allowed) {
    return ALLOW.filter((a) => !allowed.some((r) => r.file === a.file && r.name === a.name));
}

function main() {
    const json = process.argv.includes('--json');
    const dirs = [];
    for (let i = 0; i < process.argv.length; i++) {
        if (process.argv[i] === '--dir' && process.argv[i + 1]) dirs.push(process.argv[i + 1]);
    }
    const targetArg = process.argv.indexOf('--target');
    const target = targetArg > -1 && process.argv[targetArg + 1]
        ? path.resolve(process.argv[targetArg + 1])
        : path.resolve(__dirname, '..');
    const { findings, allowed, bounded } = scan(target, dirs.length ? dirs : ['lib']);
    // Stale rows are a property of THIS repo's ledger, so they are graded only
    // when this repo is the target (a fixture tree carries none of these files).
    const repoScan = target === path.resolve(__dirname, '..') && dirs.length === 0;
    const stale = repoScan ? staleAllowEntries(allowed) : [];
    const gaps = allowed.filter((r) => r.decision === 'gap');

    if (json) {
        process.stdout.write(JSON.stringify({
            findings,
            gaps,
            bounded: bounded.length,
            reviewed: allowed.length - gaps.length,
            stale
        }, null, 2) + '\n');
    } else {
        console.log('\nbounds scan: module-level collections that grow with traffic\n');
        for (const f of findings) {
            console.log(`  ✗ ${f.file}:${f.line}  ${f.name} (${f.kind}, ${f.writes} write(s), first at line ${f.firstWrite})`);
            console.log(`      written by: ${f.functions.join(', ')}`);
        }
        for (const s of stale) console.log(`  ✗ stale ledger row: ${s.file} ${s.name} matched nothing`);
        if (gaps.length) {
            console.log('\n  known gaps (reviewed, still unbounded - fix is the named cap):');
            for (const g of gaps) console.log(`  · ${g.file}:${g.line}  ${g.name} - ${g.why}`);
        }
        console.log(`\n  ${findings.length} finding(s), ${allowed.length - gaps.length} reviewed bounded, `
            + `${gaps.length} known gap(s), ${bounded.length} proved bounded, ${stale.length} stale\n`);
    }
    process.exit(findings.length || stale.length ? 1 : 0);
}

module.exports = { scan, scanText, staleAllowEntries, ALLOW, enclosingFunction, boundEvidence };

if (require.main === module) main();
