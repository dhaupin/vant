#!/usr/bin/env node
/**
 * Adversarial row gate (vant#693).
 *
 * THE GAP this closes: coverage is high because the audit rounds added rows in
 * bursts. Nothing required the NEXT sensitive module to arrive with an attack
 * row, so coverage decays one feature at a time. This gate makes the rule
 * machine-checked:
 *
 *   a changed `lib/**` module must be CLASSIFIED in
 *   scripts/adversarial-row-map.json, and a sensitive one must cite an
 *   adversarial row (a shipped pack + an attack in it), or carry an audited
 *   `noRow` annotation, or be named as a `gap`.
 *
 * THE CLASSIFICATION IS DATA, NOT A HEURISTIC. The map names each module and
 * its class (authz | crypto | parsing | transport | storage), or
 * `not-sensitive` with a reason. A module the map does not name is UNCLASSIFIED
 * and fails when it changes - fail-closed on an unknown mapping, so a new file
 * cannot slip in by having an unfamiliar name.
 *
 * WHAT A ROW MUST PROVE (deterministic, no network):
 *   - the cited pack exists under packs/public,
 *   - the cited attack name is a literal `name: '...'` in that pack,
 *   - the pack NAMES the module (`lib/<module>.js` appears in its source), so
 *     a row cannot be attributed to a pack that never touches the module.
 *   An attack that does not exist, a pack that does not exist, and a pack that
 *   never names the module are three separate refusals (ROW-ATTACK-MISSING,
 *   ROW-PACK-MISSING, ROW-NOT-LINKED).
 *
 * THE ANNOTATION PATH IS AUDITED. A `noRow` entry needs `reviewedBy`, a dated
 * `at` (YYYY-MM-DD) and a `why` of real length that names at least one
 * existing `tests/*.test.js` pin; it is printed on every run under "audited
 * no-row" and listed in `--json` as `annotations`. An unaudited annotation
 * fails (NO-ROW-UNAUDITED) and a missing/nonexistent pin fails
 * (NO-ROW-PIN-MISSING).
 *
 * THE CENSUS IS REPORTED HONESTLY. Sensitive modules with a row vs sensitive
 * modules in the map is printed as a percentage, and the walk also reports
 * the lib modules the map does not classify (count + list) with a ratchet
 * baseline so the unclassified backlog cannot grow silently. A module named
 * as a `gap` is printed on every run (not silently passed); `--strict` makes
 * gaps fail, and a changed gap module fails even without `--strict`
 * (SENSITIVE-GAP-TOUCHED).
 *
 * Usage:
 *   node scripts/adversarial-row-gate.js
 *   node scripts/adversarial-row-gate.js --files lib/foo.js,lib/bar.js
 *   node scripts/adversarial-row-gate.js --files-from changed.txt --strict
 *   node scripts/adversarial-row-gate.js --json
 *   node scripts/adversarial-row-gate.js --root <fixture> --map <file> [--packs DIR]
 *
 * Buttons: --files (comma list), --files-from (one per line), --root, --map,
 *          --packs, --strict, --json, --help.
 * Exit: 0 clean, 1 a finding (or a gap under --strict), 2 usage or IO.
 *
 * CI wiring (report only; .github/** is not this lane's): a step after the
 * checkout that writes the changed modules and runs the gate, e.g.
 *   git diff --name-only "origin/${GITHUB_BASE_REF}...HEAD" -- 'lib/*.js' > changed.txt
 *   node scripts/adversarial-row-gate.js --files-from changed.txt
 * The gate spawns no child process and reads no network, so that step needs
 * nothing installed.
 *
 * Pins: tests/adversarial-row-gate.test.js
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

/** The sensitive classes the issue names. `not-sensitive` is the one non-member. */
const SENSITIVE_CLASSES = ['authz', 'crypto', 'parsing', 'transport', 'storage'];
const ALL_CLASSES = SENSITIVE_CLASSES.concat(['not-sensitive']);

/**
 * Ratchet for the existing unclassified lib/**\/*.js backlog, measured on
 * 2026-12-27: 271 lib modules, 267 mapped, 4 unclassified. A new unclassified
 * module still fails the change gate; this baseline also stops the total from
 * growing silently. Classify modules to lower it.
 */
const UNCLASSIFIED_BASELINE = 4;
const TEST_PIN_RE = /tests\/[A-Za-z0-9._-]+\.test\.js/g;

function usage() {
    return [
        'Usage: node scripts/adversarial-row-gate.js [options]',
        '',
        '  --files a.js,b.js    the changed modules (repo-relative, comma separated)',
        '  --files-from FILE    the changed modules, one per line',
        '  --root DIR           the tree to census (default: the repo root)',
        '  --map FILE           the classification map (default: scripts/adversarial-row-map.json)',
        '  --packs DIR          the shipped packs (default: packs/public)',
        '  --strict             a named gap is a finding (a changed gap always is)',
        '  --json               machine-readable report',
        '  --help, -h           this text',
        '',
        'Exit: 0 clean, 1 a finding, 2 usage or IO.'
    ].join('\n');
}

function parseArgs(argv) {
    const opts = {
        root: ROOT,
        map: null,
        packs: null,
        files: null,
        filesFrom: null,
        strict: false,
        json: false,
        help: false
    };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        const need = (name) => {
            const next = argv[i + 1];
            if (!next) return a + ' needs a value';
            opts[name] = next;
            i++;
            return null;
        };
        if (a === '--json') opts.json = true;
        else if (a === '--strict') opts.strict = true;
        else if (a === '--help' || a === '-h') opts.help = true;
        else if (a === '--files') { const e = need('files'); if (e) return { error: e }; }
        else if (a === '--files-from') { const e = need('filesFrom'); if (e) return { error: e }; }
        else if (a === '--root') { const e = need('root'); if (e) return { error: e }; }
        else if (a === '--map') { const e = need('map'); if (e) return { error: e }; }
        else if (a === '--packs') { const e = need('packs'); if (e) return { error: e }; }
        else return { error: 'unknown argument: ' + a };
    }
    opts.root = path.resolve(opts.root);
    opts.map = path.resolve(opts.map || path.join(opts.root, 'scripts', 'adversarial-row-map.json'));
    opts.packs = path.resolve(opts.packs || path.join(opts.root, 'packs', 'public'));
    return opts;
}

// ------------------------------------------------------------------ reading ---

function readJson(file) {
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch (e) { return { io: 'cannot read ' + file + ': ' + e.message }; }
    try { return { value: JSON.parse(text) }; } catch (e) { return { io: 'invalid JSON in ' + file + ': ' + e.message }; }
}

function skipComments(s, i) {
    for (;;) {
        while (i < s.length && /\s/.test(s[i])) i++;
        if (s[i] === '/' && s[i + 1] === '/') {
            while (i < s.length && s[i] !== '\n') i++;
            continue;
        }
        if (s[i] === '/' && s[i + 1] === '*') {
            i += 2;
            while (i < s.length && !(s[i] === '*' && s[i + 1] === '/')) i++;
            i += 2;
            continue;
        }
        return i;
    }
}

function readQuoted(s, i) {
    const quote = s[i];
    if (quote !== "'" && quote !== '"') return null;
    let out = '';
    for (i++; i < s.length; i++) {
        const c = s[i];
        if (c === '\\') {
            i++;
            if (i < s.length) out += s[i];
            continue;
        }
        if (c === quote) return { value: out, next: i + 1 };
        out += c;
    }
    return null;
}

function regexAllowed(prev) {
    return !prev || /[(=,:;!?&|^~+*\-%<>]/.test(prev)
        || /\b(?:return|throw|case|typeof|void|delete|in|of|instanceof|new|yield|await|else|do)$/.test(prev);
}

function skipRegex(s, i) {
    let inClass = false;
    for (i++; i < s.length; i++) {
        const c = s[i];
        if (c === '\\') { i++; continue; }
        if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        else if (c === '/' && !inClass) {
            i++;
            while (i < s.length && /[a-z]/i.test(s[i])) i++;
            return i - 1;
        } else if (c === '\n') return i - 1;
    }
    return i;
}

function objectAttackName(el) {
    let depth = 0;
    for (let i = 0; i < el.length; i++) {
        const c = el[i];
        const n = el[i + 1];
        if (c === '/' && n === '/') { while (i < el.length && el[i] !== '\n') i++; continue; }
        if (c === '/' && n === '*') { i += 2; while (i < el.length && !(el[i] === '*' && el[i + 1] === '/')) i++; i++; continue; }
        if (c === "'" || c === '"' || c === '`') {
            const lit = readQuoted(el, i);
            if (!lit) return null;
            i = lit.next - 1;
            continue;
        }
        if (c === '(' || c === '{' || c === '[') { depth++; continue; }
        if (c === ')' || c === '}' || c === ']') { depth--; continue; }
        if (depth === 1 && (c === 'n' || c === "'") && (i === 0 || !/[A-Za-z0-9_$]/.test(el[i - 1]))) {
            let j = i;
            let key = null;
            if (el.startsWith('name', i)) { key = 'name'; j += 4; }
            else {
                const lit = readQuoted(el, i);
                if (lit && lit.value === 'name') { key = 'name'; j = lit.next; }
            }
            if (key) {
                while (j < el.length && /\s/.test(el[j])) j++;
                if (el[j] === ':') {
                    j++;
                    while (j < el.length && /\s/.test(el[j])) j++;
                    const lit = readQuoted(el, j);
                    if (lit) return lit.value;
                }
            }
        }
    }
    return null;
}

function callAttackName(el) {
    let i = 0;
    if (!/[A-Za-z_$]/.test(el[i] || '')) return null;
    while (i < el.length && /[A-Za-z0-9_$]/.test(el[i])) i++;
    while (i < el.length && /\s/.test(el[i])) i++;
    if (el[i] !== '(') return null;
    i++;
    while (i < el.length && /\s/.test(el[i])) i++;
    const lit = readQuoted(el, i);
    return lit ? lit.value : null;
}

/**
 * Attack names a pack declares at the top level of its `attacks` array.
 * Objects carry a direct `name:` property; factory rows like `row('name', ...)`
 * carry the name as the first argument. Nested request/roster objects and the
 * pack's own export name are not attacks.
 */
function attacksOf(text) {
    const src = String(text || '');
    const out = new Set();
    const re = /attacks\s*[:=]\s*\[/g;
    let m;
    while ((m = re.exec(src))) {
        let i = m.index + m[0].length;
        let depth = 1;
        let start = i;
        let quote = null;
        let prevSig = '';
        const elements = [];
        for (; i < src.length && depth > 0; i++) {
            const c = src[i];
            const n = src[i + 1];
            if (quote) {
                if (c === '\\') { i++; continue; }
                if (c === quote) quote = null;
                continue;
            }
            if (c === '/' && n === '/') { while (i < src.length && src[i] !== '\n') i++; continue; }
            if (c === '/' && n === '*') { i += 2; while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i++; i++; continue; }
            if (c === '/' && regexAllowed(prevSig)) { i = skipRegex(src, i); prevSig = '/'; continue; }
            if (c === "'" || c === '"' || c === '`') { quote = c; prevSig = c; continue; }
            if (c === '(' || c === '{' || c === '[') { depth++; prevSig = c; continue; }
            if (c === ')' || c === '}' || c === ']') {
                depth--;
                prevSig = c;
                if (depth === 0) { elements.push(src.slice(start, i)); break; }
                continue;
            }
            if (c === ',' && depth === 1) { elements.push(src.slice(start, i)); start = i + 1; prevSig = ','; continue; }
            if (!/\s/.test(c)) prevSig = c;
        }
        for (const raw of elements) {
            const begin = skipComments(raw, 0);
            const el = raw.slice(begin).trim();
            if (!el) continue;
            const name = el[0] === '{' ? objectAttackName(el) : callAttackName(el);
            if (name && /^[a-z0-9-]+$/.test(name)) out.add(name);
        }
        re.lastIndex = i;
    }
    return out;
}

/**
 * The shipped packs: name -> { dep, source, attacks }.
 * A pack is a directory with an index.mjs (the loader entry).
 */
function loadPacks(packsDir) {
    const packs = new Map();
    let entries;
    try { entries = fs.readdirSync(packsDir, { withFileTypes: true }); } catch (e) { return { io: 'cannot read ' + packsDir + ': ' + e.message }; }
    for (const ent of entries) {
        if (!ent.isDirectory()) continue;
        const file = path.join(packsDir, ent.name, 'index.mjs');
        let source;
        try { source = fs.readFileSync(file, 'utf8'); } catch (e) { continue; }
        packs.set(ent.name, { dep: ent.name, file, source, attacks: attacksOf(source) });
    }
    return { packs };
}

function normalizeChanged(raw) {
    const out = [];
    for (const line of String(raw).split(/[\n,]/)) {
        const p = line.trim().replace(/\\/g, '/');
        if (!p) continue;
        if (!p.startsWith('lib/') || !p.endsWith('.js')) continue;
        if (p.startsWith('lib/vendor/')) continue;
        if (out.indexOf(p) === -1) out.push(p);
    }
    return out.sort();
}

function readChanged(opts) {
    let raw = '';
    if (opts.filesFrom) {
        try { raw += fs.readFileSync(path.resolve(opts.filesFrom), 'utf8'); }
        catch (e) { return { io: 'cannot read ' + opts.filesFrom + ': ' + e.message }; }
    }
    if (opts.files) raw += '\n' + opts.files;
    return { files: normalizeChanged(raw) };
}

// ------------------------------------------------------------------- census ---

function isSensitive(entry) {
    return SENSITIVE_CLASSES.indexOf(entry.class) !== -1;
}

function audited(annotation) {
    if (!annotation || typeof annotation !== 'object') return 'a no-row annotation needs reviewedBy, at (YYYY-MM-DD) and why';
    if (typeof annotation.reviewedBy !== 'string' || !annotation.reviewedBy.trim()) return 'noRow.reviewedBy is empty';
    if (typeof annotation.at !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(annotation.at)) return 'noRow.at must be a YYYY-MM-DD date';
    if (typeof annotation.why !== 'string' || annotation.why.trim().length < 20) return 'noRow.why must say why in at least 20 characters';
    return null;
}

/** Every `lib/**\/*.js` module in the tree (vendor excluded), repo-relative. */
function listLibModules(root) {
    const out = [];
    const walk = (dir, rel) => {
        let entries;
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
        for (const ent of entries) {
            const relPath = rel + '/' + ent.name;
            if (ent.isDirectory()) {
                if (relPath === 'lib/vendor') continue;
                walk(path.join(dir, ent.name), relPath);
            } else if (ent.isFile() && ent.name.endsWith('.js')) {
                out.push(relPath);
            }
        }
    };
    walk(path.join(root, 'lib'), 'lib');
    return out.sort();
}

/** Distinct tests/*.test.js paths named in a noRow.why annotation. */
function citedTestPins(why) {
    const set = new Set();
    let m;
    TEST_PIN_RE.lastIndex = 0;
    while ((m = TEST_PIN_RE.exec(String(why || '')))) set.add(m[0]);
    return Array.from(set).sort();
}

/**
 * Run the gate. Pure over its inputs except for the existence checks and the
 * pack reads, which are the point.
 *
 * @param {{root:string, map:string, packs:string, files:string[], strict:boolean}} opts
 */
function audit(opts) {
    const mapRead = readJson(opts.map);
    if (mapRead.io) return { io: mapRead.io };
    const map = mapRead.value;
    if (!map || typeof map !== 'object' || map.version !== 1 || !map.modules || typeof map.modules !== 'object') {
        return { io: 'the map must be { "version": 1, "modules": { ... } }: ' + opts.map };
    }
    const packsRead = loadPacks(opts.packs);
    if (packsRead.io) return { io: packsRead.io };
    const packs = packsRead.packs;

    const findings = [];
    const fail = (rule, module, detail) => findings.push({ rule, module, detail });
    const annotations = [];
    const gaps = [];
    const withRows = [];

    const names = Object.keys(map.modules).sort();
    for (const module of names) {
        const entry = map.modules[module];
        if (!entry || typeof entry !== 'object') {
            fail('MAP-INVALID', module, 'the map entry must be an object');
            continue;
        }
        if (!fs.existsSync(path.join(opts.root, module))) {
            fail('STALE-ENTRY', module, 'the map names a module that does not exist in this tree');
        }
        if (typeof entry.class !== 'string' || ALL_CLASSES.indexOf(entry.class) === -1) {
            fail('CLASS-UNKNOWN', module, 'class must be one of ' + ALL_CLASSES.join(', ') + ' (got ' + JSON.stringify(entry.class) + ')');
            continue;
        }
        if (entry.class === 'not-sensitive') {
            if (typeof entry.why !== 'string' || entry.why.trim().length < 10) {
                fail('NOT-SENSITIVE-NO-REASON', module, 'a not-sensitive classification must say why (10+ characters)');
            }
            continue;
        }

        const rows = Array.isArray(entry.rows) ? entry.rows : [];
        for (const row of rows) {
            if (!row || typeof row.pack !== 'string' || typeof row.attack !== 'string') {
                fail('ROW-INVALID', module, 'a row must be { "pack": "<pack>", "attack": "<attack>" }');
                continue;
            }
            const pack = packs.get(row.pack);
            if (!pack) {
                fail('ROW-PACK-MISSING', module, 'row cites pack `' + row.pack + '`, which is not under ' + path.basename(opts.packs));
                continue;
            }
            if (!pack.attacks.has(row.attack)) {
                fail('ROW-ATTACK-MISSING', module, 'pack `' + row.pack + '` declares no attack `' + row.attack + '`');
                continue;
            }
            const link = 'lib/' + module.replace(/^lib\//, '');
            if (!pack.source.includes(link)) {
                fail('ROW-NOT-LINKED', module, 'pack `' + row.pack + '` never names `' + link + '` - the row cannot be credited to this module');
                continue;
            }
        }

        const annotationProblem = entry.noRow === undefined ? null : audited(entry.noRow);
        if (entry.noRow !== undefined && annotationProblem) {
            fail('NO-ROW-UNAUDITED', module, annotationProblem);
        } else if (entry.noRow !== undefined) {
            const pins = citedTestPins(entry.noRow.why);
            const missingPins = pins.filter((p) => !fs.existsSync(path.join(opts.root, p)));
            if (!pins.length) {
                fail('NO-ROW-PIN-MISSING', module, 'noRow.why must name an existing tests/*.test.js pin');
            } else if (missingPins.length) {
                fail('NO-ROW-PIN-MISSING', module, 'noRow.why cites a test that does not exist: ' + missingPins.join(', '));
            }
            annotations.push({ module, class: entry.class, reviewedBy: entry.noRow.reviewedBy, at: entry.noRow.at, why: entry.noRow.why });
        }

        const hasGap = entry.gap !== undefined;
        if (hasGap) {
            if (!entry.gap || typeof entry.gap.why !== 'string' || !entry.gap.why.trim()) {
                fail('GAP-NO-REASON', module, 'a gap must say why there is no row');
            } else {
                gaps.push({ module, class: entry.class, why: entry.gap.why });
            }
        }

        if (rows.length && !findings.some((f) => f.module === module && f.rule.startsWith('ROW-'))) {
            withRows.push(module);
        } else if (!rows.length && entry.noRow === undefined && !hasGap) {
            fail('SENSITIVE-NO-ROW', module, 'sensitive module with no adversarial row, no audited no-row annotation and no named gap');
        }
    }

    // The merge rule: a module in the change set must be classified, and a
    // sensitive one must carry a row or an audited annotation. A gap does not
    // cover a CHANGE - it is a fact about the old tree, not a permission slip.
    const changed = Array.isArray(opts.files) ? opts.files : [];
    for (const module of changed) {
        const entry = map.modules[module];
        if (!entry) {
            fail('UNCLASSIFIED', module, 'changed lib module is not in the sensitivity map - add a class (and a row if sensitive)');
            continue;
        }
        if (entry.class === 'not-sensitive') continue;
        if (ALL_CLASSES.indexOf(entry.class) === -1) continue; // already CLASS-UNKNOWN
        const rows = Array.isArray(entry.rows) ? entry.rows : [];
        const rowOk = rows.length > 0 && !findings.some((f) => f.module === module && f.rule.startsWith('ROW-'));
        const annotationOk = entry.noRow !== undefined && !audited(entry.noRow);
        if (rowOk || annotationOk) continue;
        if (entry.gap !== undefined) {
            fail('SENSITIVE-GAP-TOUCHED', module, 'this change touches a module with no adversarial row; add a row or an audited no-row annotation before it lands');
            continue;
        }
        fail('SENSITIVE-NO-ROW', module, 'this change touches a sensitive module with no adversarial row');
    }

    const sensitive = names.filter((m) => map.modules[m] && isSensitive(map.modules[m]) && fs.existsSync(path.join(opts.root, m)));
    const libModules = listLibModules(opts.root);
    const mappedExisting = libModules.filter((m) => Object.prototype.hasOwnProperty.call(map.modules, m));
    const unclassified = libModules.filter((m) => !Object.prototype.hasOwnProperty.call(map.modules, m));
    if (unclassified.length > UNCLASSIFIED_BASELINE) {
        fail('UNCLASSIFIED-GROWTH', 'lib', unclassified.length + ' unclassified lib module(s) exceed the baseline of '
            + UNCLASSIFIED_BASELINE + ' - classify new modules in scripts/adversarial-row-map.json');
    }
    const census = {
        sensitive: sensitive.length,
        withRows: withRows.filter((m) => sensitive.indexOf(m) !== -1).length,
        auditedNoRow: annotations.filter((a) => sensitive.indexOf(a.module) !== -1).length,
        gaps: gaps.filter((g) => sensitive.indexOf(g.module) !== -1).length,
        percent: sensitive.length ? Math.round((withRows.filter((m) => sensitive.indexOf(m) !== -1).length / sensitive.length) * 1000) / 10 : 0,
        libModules: libModules.length,
        mapped: mappedExisting.length,
        unclassified: unclassified.length,
        unclassifiedBaseline: UNCLASSIFIED_BASELINE
    };

    const ok = findings.length === 0 && !(opts.strict && census.gaps > 0);
    return { ok, census, changed, findings, gaps, annotations, unclassified, map: opts.map, packs: opts.packs };
}

// --------------------------------------------------------------------- main ---

function printHuman(report) {
    console.log('\nadversarial row gate (vant#693)\n');
    const c = report.census;
    console.log('  sensitive modules: ' + c.sensitive
        + ' (' + c.withRows + ' with a row, ' + c.auditedNoRow + ' audited no-row, ' + c.gaps + ' named gap(s))'
        + ' -> ' + c.percent + '% with a row');
    console.log('  lib modules:       ' + c.libModules + ' (' + c.mapped + ' mapped, ' + c.unclassified
        + ' unclassified; baseline ' + c.unclassifiedBaseline + ')');
    console.log('  changed modules:   ' + (report.changed.length ? report.changed.join(', ') : '(none - census only)'));
    if (report.gaps.length) {
        console.log('\n  named gaps (no row yet; --strict fails these):');
        for (const g of report.gaps) console.log('    · ' + g.module + ' (' + g.class + ') - ' + g.why);
    }
    if (report.annotations.length) {
        console.log('\n  audited no-row annotations:');
        for (const a of report.annotations) console.log('    · ' + a.module + ' (' + a.class + ') - ' + a.reviewedBy + ' at ' + a.at + ': ' + a.why);
    }
    if (report.unclassified.length) {
        console.log('\n  unclassified lib modules (not in the map; a change to one fails UNCLASSIFIED):');
        for (const m of report.unclassified) console.log('    · ' + m);
    }
    if (report.findings.length) {
        console.log('\n  findings:');
        for (const f of report.findings) console.log('  ✗ ' + f.rule + ' ' + f.module + ' :: ' + f.detail);
    }
    console.log('\n  ' + (report.ok ? 'OK' : 'FAILED') + ' (' + report.findings.length + ' finding(s), '
        + report.census.gaps + ' gap(s))\n');
}

function main() {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.error) { console.error(opts.error + '\n\n' + usage()); process.exit(2); }
    if (opts.help) { console.log(usage()); process.exit(0); }
    const changed = readChanged(opts);
    if (changed.io) { console.error(changed.io); process.exit(2); }
    const report = audit(Object.assign({}, opts, { files: changed.files }));
    if (report.io) { console.error(report.io); process.exit(2); }
    if (opts.json) process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    else printHuman(report);
    process.exit(report.ok ? 0 : 1);
}

module.exports = {
    SENSITIVE_CLASSES,
    ALL_CLASSES,
    UNCLASSIFIED_BASELINE,
    parseArgs,
    normalizeChanged,
    attacksOf,
    loadPacks,
    audited,
    listLibModules,
    citedTestPins,
    audit
};

if (require.main === module) main();
