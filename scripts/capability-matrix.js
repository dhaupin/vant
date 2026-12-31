#!/usr/bin/env node
/**
 * Capability matrix (vant#685): which capability gates which operation, at a
 * real call site, generated from the code.
 *
 *   node scripts/capability-matrix.js           # write labs/capability-matrix.md
 *   node scripts/capability-matrix.js --check   # fail when the file is stale
 *
 * Why this exists
 *   Capabilities (canRead, canWrite, canNetwork, canExec, ...) are asked in
 *   dozens of modules. Nothing listed those checks, so "is this operation
 *   gated?" had no answer you could read. The round-10 class is the proof: a
 *   gate that existed but was swallowed stayed invisible for months, because
 *   nobody had written down which operations were supposed to ask.
 *
 * What it scans
 *   Three coverage sources, all resolved against the tree:
 *     sites      - every place the code ASKS a capability: the shared gate
 *                  (checkCapability / requireCapability), brain's local
 *                  _requireCapability, a direct sandbox probe
 *                  (sandbox.can('canX') or sandbox.canX()), the traveler's
 *                  read/write helper, and the MCP write classifier.
 *     executor   - the capability map inside sandbox._canExecute(), which asks
 *                  `this.capabilities[cap]` through a variable, so no literal
 *                  ask exists to scan.
 *     sudo scope - CAP_TO_SCOPE, which `Sandbox#can` consults before the
 *                  static table. A mapping, not an enforcement point: it is
 *                  reported, not counted as a site.
 *
 * What it cannot see
 *   A static scan: a capability asked inside a helper appears once, at the
 *   helper, not once per caller. A capability name assembled from variables
 *   (`op === 'delete' ? 'canDelete' : null` in lib/tmp.js) is not a literal
 *   ask and is not counted. Commented lines are skipped. The scan reads the
 *   tree, so a renamed function or a dropped check shows up here. A row's
 *   identity is its file plus its trimmed source line, NOT a line number:
 *   an insertion above a site must not restamp this file (vant#941), and the
 *   check resolves each row by that text, which is the stronger property.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const OUT_REL = 'labs/capability-matrix.md';
const SANDBOX_REL = 'lib/sandbox.js';

const SCAN_ROOTS = ['lib', 'bin'];
const SKIP_DIRS = new Set(['node_modules', '.git', 'web', 'models', 'state']);

/**
 * The functions that answer. A row here is a claim about a real function body,
 * so it carries the source text that must still be found.
 */
const MECHANISMS = [
    {
        name: 'gate.checkCapability',
        file: 'lib/gate.js',
        text: 'function checkCapability(capability, options = {})',
        answers: 'sandbox.can(capability); default-denies an untouched or absent standalone library sandbox, enforces a configured sandbox, and explicit VANT_GATE_STRICT=0 allows the legacy advisory posture'
    },
    {
        name: 'gate.requireCapability',
        file: 'lib/gate.js',
        text: 'function requireCapability(capability, options = {})',
        answers: 'the same verdict, thrown as CAPABILITY_NOT_ALLOWED'
    },
    {
        name: 'sandbox.can',
        file: SANDBOX_REL,
        text: 'can(cap) {',
        answers: 'true only for capabilities[cap] === true, a sudo task scope, or an active durable grant'
    },
    {
        name: 'sandbox._canExecute',
        file: SANDBOX_REL,
        text: 'async _canExecute(type) {',
        answers: 'the static capability for a work type, then the quota and concurrency limits'
    },
    {
        name: 'mcp._isMcpWriteMethod',
        file: 'lib/mcp.js',
        text: 'function _isMcpWriteMethod(method) {',
        answers: 'write (fail closed) or read; picks the pipeline, and the write pipeline asks canWrite'
    }
];

/**
 * The ask shapes. Order matters for the "first match on a line" rule: a line
 * that calls requireCapability is a gate row, not a method probe. The leading
 * lookbehind keeps module-local helpers named `_checkCapability` (consensus
 * has one, backed by its own Set) out of the gate census.
 */
const PATTERNS = [
    { mech: 'gate.check', re: /(?<![_$\w])(?:checkCapability|requireCapability)\(\s*'([A-Za-z]+)'/ },
    { mech: 'brain._requireCapability', re: /(?<![_$\w])_requireCapability\(\s*'([A-Za-z]+)'/ },
    // A module-local `_checkCapability('canX')` counts only when its own
    // definition delegates to the gate (market, teams). Consensus has a helper
    // with that name backed by its own Set, and it is not a sandbox capability.
    { mech: 'module.gate', re: /(?<![_$\w])_checkCapability\(\s*'([A-Za-z]+)'/, needsGateHelper: true },
    { mech: 'sandbox.can', re: /\.can\(\s*'(can[A-Za-z]+)'\s*\)/ },
    { mech: 'sandbox.method', re: /\.(canRead|canWrite|canNetwork|canExec|canSpawn)\(\s*\)/ },
    { mech: 'traveler._can', re: /_can\(\s*'(read|write)'\s*\)/ },
    { mech: 'mcp.classifier', re: /_isMcpWriteMethod\(\s*[A-Za-z_$]/, fixed: 'canWrite (write tools)' }
];

const TRAVELER_CAP = { read: 'canRead', write: 'canWrite' };

/** The brain-shaped keys in DEFAULT_CAPABILITIES: words, not capability names. */
const BRAIN_WORDS = new Set(['read', 'write', 'load', 'list', 'exists', 'search', 'identity', 'start', 'goals', 'learnings']);

function walk(dir, out) {
    let entries = [];
    try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (e) {
        return out;
    }
    for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            if (SKIP_DIRS.has(entry.name)) continue;
            walk(full, out);
        } else if (entry.isFile() && entry.name.endsWith('.js')) {
            out.push(full);
        }
    }
    return out;
}

/** Is the line a comment or a definition-shaped forwarder, not an ask? */
function looksLikeCode(line) {
    const t = line.trim();
    if (!t) return false;
    if (t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) return false;
    // lib/sandbox.js forwarders: canRead: () => defaultSandbox.can('canRead'),
    if (/^can[A-Z][A-Za-z]*\s*:\s*\(\)\s*=>/.test(t)) return false;
    // the classifier's own definition, not a call to it
    if (/^function _isMcpWriteMethod/.test(t)) return false;
    return true;
}

/**
 * Does this file define a `_checkCapability` helper that asks the shared gate?
 * Read the helper's own body, so a same-named local permission set is not
 * counted as a capability ask.
 */
function hasGateHelper(source) {
    const start = source.search(/function _checkCapability\s*\(/);
    if (start < 0) return false;
    const end = source.indexOf('\n}', start);
    const body = source.slice(start, end < 0 ? source.length : end);
    // A dot before checkCapability: the helper's own NAME also matches
    // /checkCapability\(/, so a bare-name test would bless every same-named
    // local helper (consensus has one backed by a Set).
    return /\.checkCapability\(|\.can\(/.test(body);
}

function capabilityOf(pattern, match, mech) {
    if (pattern.fixed) return pattern.fixed;
    const raw = match[1];
    if (mech === 'traveler._can') return TRAVELER_CAP[raw] || raw;
    return raw;
}

/**
 * Scan the tree.
 * @returns {{ sites: object[], declared: object, mechanisms: object[], wiring: object }}
 */
function scan(root = ROOT) {
    const files = [];
    for (const rel of SCAN_ROOTS) walk(path.join(root, rel), files);

    const sites = [];
    for (const full of files.sort()) {
        const rel = path.relative(root, full).split(path.sep).join('/');
        let lines;
        try {
            lines = fs.readFileSync(full, 'utf8').split('\n');
        } catch (e) {
            continue;
        }
        const gateHelper = hasGateHelper(lines.join('\n'));
        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            if (!looksLikeCode(line)) continue;
            for (const pattern of PATTERNS) {
                if (pattern.needsGateHelper && !gateHelper) continue;
                const match = pattern.re.exec(line);
                if (!match) continue;
                sites.push({
                    capability: capabilityOf(pattern, match, pattern.mech),
                    mechanism: pattern.mech,
                    file: rel,
                    line: i + 1,
                    text: line.trim().slice(0, 160)
                });
                break;
            }
        }
    }

    const mechanisms = MECHANISMS.map((m) => {
        const src = readText(root, m.file);
        const lines = src === null ? [] : src.split('\n');
        const index = lines.findIndex((l) => l.trim().startsWith(m.text) || l.includes(m.text));
        return { ...m, line: index >= 0 ? index + 1 : null, resolved: index >= 0 };
    });

    return { sites, declared: readDeclared(root), mechanisms, wiring: readWiring(root) };
}

function readText(root, rel) {
    try {
        return fs.readFileSync(path.join(root, rel), 'utf8');
    } catch (e) {
        return null;
    }
}

/** Parse a `const NAME = { key: 'value', ... };` block out of a source file. */
function parseMapBlock(src, anchor) {
    const out = {};
    if (!src) return out;
    const start = src.indexOf(anchor);
    if (start < 0) return out;
    const end = src.indexOf('};', start);
    const block = src.slice(start + anchor.length, end < 0 ? src.length : end);
    for (const line of block.split('\n')) {
        const m = /^\s*([A-Za-z][A-Za-z0-9_]*):\s*'([A-Za-z0-9]+)'/.exec(line);
        if (m) out[m[1]] = m[2];
    }
    return out;
}

/**
 * Parse the capability table the sandbox declares. Parsing (not requiring)
 * keeps this script cheap and side-effect free.
 * @returns {Record<string, boolean>} capability -> default
 */
function readDeclared(root) {
    const src = readText(root, SANDBOX_REL);
    const out = {};
    if (!src) return out;
    const start = src.indexOf('const DEFAULT_CAPABILITIES = {');
    if (start < 0) return out;
    const end = src.indexOf('\n};', start);
    const block = src.slice(start, end < 0 ? src.length : end);
    for (const line of block.split('\n')) {
        const m = /^\s*([A-Za-z][A-Za-z0-9_]*):\s*(true|false)\b/.exec(line);
        if (m) out[m[1]] = m[2] === 'true';
    }
    return out;
}

/**
 * The two maps that reach a capability without a literal ask: the executor's
 * work-type map (sandbox asks capabilities[cap] through a variable) and the
 * sudo scope map (Sandbox#can consults a task scope first).
 */
function readWiring(root) {
    const src = readText(root, SANDBOX_REL) || '';
    // Anchor on the executor: `canBrain()` has a capMap of its own (the brain
    // words -> canRead/canWrite), and it is not a work-type gate.
    const executorAt = src.indexOf('async _canExecute(type) {');
    const executorSrc = executorAt < 0 ? '' : src.slice(executorAt);
    const workTypeToCap = parseMapBlock(executorSrc, 'const capMap = {');
    const capToScope = parseMapBlock(src, 'const CAP_TO_SCOPE = {');
    const executorTypes = {};
    for (const [workType, cap] of Object.entries(workTypeToCap)) {
        if (!executorTypes[cap]) executorTypes[cap] = [];
        executorTypes[cap].push(workType);
    }
    return { executorTypes, capToScope, workTypeToCap };
}

const byFileLine = (a, b) => (a.file === b.file ? a.line - b.line : a.file < b.file ? -1 : 1);

/**
 * Group the measurements and name the gaps.
 * @returns {object} counts, coverage rows, unresolved mechanisms
 */
function audit(result) {
    const { sites, declared, mechanisms, wiring } = result;
    const sorted = sites.slice().sort(byFileLine);

    const byCapability = {};
    for (const site of sorted) {
        if (!byCapability[site.capability]) byCapability[site.capability] = [];
        byCapability[site.capability].push(site);
    }

    const coverage = [];
    for (const cap of Object.keys(declared).sort()) {
        const asked = byCapability[cap] || [];
        const executorTypes = (wiring && wiring.executorTypes && wiring.executorTypes[cap]) || [];
        const sudoScope = (wiring && wiring.capToScope && wiring.capToScope[cap]) || null;
        let verdict;
        if (asked.length) verdict = 'gated at ' + asked.length + ' site(s)';
        else if (executorTypes.length) verdict = 'gated by sandbox.execute as work type `' + executorTypes.join('`, `') + '`';
        else verdict = '**declared only** - no check reads it';
        coverage.push({
            capability: cap,
            declared: declared[cap],
            sites: asked.length,
            executorTypes,
            sudoScope,
            verdict,
            askedNotDeclared: false
        });
    }
    // Capabilities asked by name but absent from the declared table: a
    // configured sandbox answers false, so the check refuses by construction.
    for (const cap of Object.keys(byCapability).sort()) {
        if (cap in declared) continue;
        if (cap.startsWith('canWrite (')) continue;
        coverage.push({
            capability: cap,
            declared: null,
            sites: byCapability[cap].length,
            executorTypes: [],
            sudoScope: null,
            verdict: '**asked, not declared** - a configured sandbox denies it',
            askedNotDeclared: true
        });
    }

    const declaredOnly = coverage.filter((c) => c.declared !== null && !c.sites && !c.executorTypes.length);
    const undeclared = coverage.filter((c) => c.askedNotDeclared);
    const unresolved = mechanisms.filter((m) => !m.resolved)
        .map((m) => ({ kind: 'mechanism', name: m.name, file: m.file }));

    return {
        sorted,
        byCapability,
        declared,
        coverage,
        declaredOnly,
        undeclared,
        unresolved,
        counts: {
            declared: Object.keys(declared).length,
            asked: Object.keys(byCapability).filter((c) => !c.startsWith('canWrite (')).length,
            sites: sorted.length,
            mechanisms: mechanisms.length,
            declaredOnly: declaredOnly.length,
            undeclared: undeclared.length
        }
    };
}

function renderCell(value) {
    return String(value).replace(/\|/g, '\\|');
}

function render(result) {
    const a = audit(result);
    const lines = [];

    lines.push('# Capability matrix (generated)');
    lines.push('');
    lines.push('<!-- Generated by scripts/capability-matrix.js. Do not edit by hand:');
    lines.push('     run the script, and run it with --check in CI. -->');
    lines.push('');
    lines.push('Which capability gates which operation, and where the check lives.');
    lines.push('Regenerate with `node scripts/capability-matrix.js`; the check mode is `--check`.');
    lines.push('');
    lines.push('A capability nobody asks is decoration. This table is how a missing check');
    lines.push('becomes visible: the round-10 class (a gate that existed but was swallowed)');
    lines.push('could not be seen because the checks were never listed.');
    lines.push('');
    lines.push('## Counts');
    lines.push('');
    lines.push('| measure | value |');
    lines.push('|---|---|');
    lines.push(`| capabilities declared in \`${SANDBOX_REL}\` | ${a.counts.declared} |`);
    lines.push(`| capabilities asked by name in \`lib/\` + \`bin/\` | ${a.counts.asked} |`);
    lines.push(`| enforcement sites (scanned) | ${a.counts.sites} |`);
    lines.push(`| mechanisms (declared functions) | ${a.counts.mechanisms} |`);
    lines.push(`| declared capabilities no check reads | ${a.counts.declaredOnly} |`);
    lines.push(`| capabilities asked but not declared | ${a.counts.undeclared} |`);
    lines.push('');
    lines.push('## Mechanisms');
    lines.push('');
    lines.push('The functions that answer. Each row is resolved against its source text.');
    lines.push('');
    lines.push('| mechanism | answers | site |');
    lines.push('|---|---|---|');
    for (const m of result.mechanisms) {
        lines.push(`| \`${m.name}\` | ${renderCell(m.answers)} | \`${m.file}\` |`);
    }
    lines.push('');
    lines.push('## Capability coverage');
    lines.push('');
    lines.push('One row per capability. `sites` counts literal asks; `executor` names the');
    lines.push('work types whose static capability check reaches it through a variable;');
    lines.push('`sudo scope` is the task scope `Sandbox#can` unions in first.');
    lines.push('');
    lines.push('| capability | declared | sites | executor | sudo scope | verdict |');
    lines.push('|---|---|---|---|---|---|');
    for (const row of a.coverage) {
        const declared = row.declared === null ? '-' : (row.declared ? 'allow' : '**deny**');
        const executor = row.executorTypes.length ? '`' + row.executorTypes.join('`, `') + '`' : '-';
        const scope = row.sudoScope ? '`' + row.sudoScope + '`' : '-';
        lines.push(`| \`${row.capability}\` | ${declared} | ${row.sites} | ${executor} | ${scope} | ${row.verdict} |`);
    }
    lines.push('');
    lines.push('## The gaps this table shows');
    lines.push('');
    if (!a.declaredOnly.length) {
        lines.push('Every declared capability is read by a check.');
    } else {
        lines.push('Declared and read by no check:');
        lines.push('');
        for (const row of a.declaredOnly) {
            const brainWord = BRAIN_WORDS.has(row.capability);
            const why = brainWord
                ? 'a brain word, not a capability name: `canBrain()` asks `canRead`/`canWrite` instead, so setting this key grants nothing'
                : 'declared in the capability table and never read';
            const cost = row.declared
                ? 'harmless but misleading'
                : 'an operator who grants it gets no permission';
            lines.push(`- \`${row.capability}\` (default ${row.declared ? 'allow' : '**deny**'}) - ${why}; ${cost}.`);
        }
    }
    lines.push('');
    if (a.undeclared.length) {
        lines.push('Asked but not declared:');
        lines.push('');
        for (const row of a.undeclared) {
            const where = [...new Set((a.byCapability[row.capability] || []).map((s) => '`' + s.file + '`'))].join(', ');
            lines.push(`- \`${row.capability}\` at ${where} - not in DEFAULT_CAPABILITIES, so a configured sandbox refuses it and no supported grant can turn it on.`);
        }
        lines.push('');
    }
    lines.push('## Sites');
    lines.push('');
    lines.push('Every place the code asks a capability, in tree order. `site` is the');
    lines.push('trimmed source line and it IS the identity: a row resolves when that exact');
    lines.push('line is still in that file, so a renamed function or a dropped check is');
    lines.push('visible and an unrelated edit above it is not (a line number would move on');
    lines.push('every insertion and rot the moment it did - vant#941).');
    lines.push('');
    lines.push('| capability | mechanism | file | site |');
    lines.push('|---|---|---|---|');
    for (const site of a.sorted) {
        lines.push(`| \`${site.capability}\` | ${site.mechanism} | \`${site.file}\` | \`${renderCell(site.text)}\` |`);
    }
    lines.push('');
    lines.push('## What this table does not cover');
    lines.push('');
    lines.push('- A capability asked inside a helper appears once, at the helper, not once');
    lines.push('  per caller.');
    lines.push('- A capability name built from a variable is not a literal ask and is not');
    lines.push('  counted. `lib/tmp.js` picks `canDelete` that way.');
    lines.push('- The scan reads `lib/` and `bin/`. The web apps and `scripts/` are out of');
    lines.push('  scope.');
    lines.push('- It reports where a capability is asked, not whether the answer is');
    lines.push('  correct. A swallowed refusal is `tests/audit-round10.test.js`');
    lines.push('  (`scripts/audit-swallow.js`) territory.');
    lines.push('- The executor reads the STATIC table (`this.capabilities[cap]`), not');
    lines.push('  `can()`. A sudo task scope or a durable grant widens `Sandbox#can` but');
    lines.push('  not `Sandbox#execute`, so a work type can be refused while `can()` says');
    lines.push('  yes. That is stricter, not looser, and it is a real difference.');
    lines.push('');
    return lines.join('\n');
}

function main(argv) {
    const result = scan(ROOT);
    const text = render(result);
    const target = path.join(ROOT, OUT_REL);

    if (argv.includes('--check')) {
        const current = readText(ROOT, OUT_REL);
        if (current === text) {
            const a = audit(result);
            console.log(`CAPABILITY MATRIX: up to date (${a.counts.sites} sites, ${a.counts.asked} capabilities, ${a.counts.declaredOnly} declared only)`);
            return 0;
        }
        const have = (current || '').split('\n');
        const want = text.split('\n');
        const at = want.findIndex((line, i) => line !== have[i]);
        console.error('CAPABILITY MATRIX: stale (' + OUT_REL + ')');
        console.error('  first difference at line ' + (at + 1));
        console.error('  expected: ' + String(want[at]).slice(0, 200));
        console.error('  found:    ' + String(have[at]).slice(0, 200));
        console.error('  regenerate: node scripts/capability-matrix.js');
        return 1;
    }

    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
    const a = audit(result);
    console.log(`CAPABILITY MATRIX: ${a.counts.sites} sites, ${a.counts.asked} capabilities asked, ` +
        `${a.counts.declaredOnly} declared-only, ${a.counts.undeclared} asked-not-declared -> ${OUT_REL}`);
    return 0;
}

module.exports = { scan, audit, render, main, readDeclared, readWiring, PATTERNS, MECHANISMS, OUT_REL, SANDBOX_REL };

if (require.main === module) {
    process.exit(main(process.argv.slice(2)));
}
