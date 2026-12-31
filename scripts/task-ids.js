#!/usr/bin/env node
/**
 * task-ids - allocate and check portable task keys (vant#790, ported from
 * mycelium's `scripts/task_ids.py`).
 *
 * A task key names ONE unit of work across its branch, pull request, report,
 * receipt and ledger row. The main thread allocates it before a branch starts;
 * the agent doing the work never chooses its own key.
 *
 *   T<number>-<LANE>-<nonce>          T1000-VANT-W4ERA
 *
 *   T        literal, uppercase
 *   number   three or more digits, a monotonic ordering hint (not a global
 *            uniqueness guarantee)
 *   LANE     uppercase lane token (VANT, SEC, BRAIN, MESH, WEB, DOCS, ...)
 *   nonce    exactly five Crockford Base32 characters
 *            (0123456789ABCDEFGHJKMNPQRSTVWXYZ - no I, L, O or U)
 *
 * Why a nonce: the number keeps keys readable and ordered, and the nonce keeps
 * the namespace safe when two allocators race or several agents work at once.
 * Five characters give 33,554,432 values; the cost is five characters.
 *
 * THE VANT NAMESPACE: keys start at T1000, so a vant key can never be mistaken
 * for a mycelium legacy key (T1-T254) or a mycelium nonce key (T255+). Lane and
 * nonce are required from T1000, which means every vant key carries both.
 *
 * ALLOCATION IS SCAN-BASED, like the reference: `next` reads the task ledger,
 * the artifact directories and the OPEN pull requests (title + body), so a key
 * already claimed by a draft PR is not handed out twice. It fails closed when
 * GitHub is unreachable; `--offline` is the explicit local-only escape hatch.
 * A true simultaneous allocation can still race, which is exactly what the
 * nonce is for - `check` then flags the duplicate BASE as a near-collision.
 *
 * Usage:
 *   node scripts/task-ids.js next --lane VANT [--offline] [--json]
 *   node scripts/task-ids.js check [--github]
 *   node scripts/task-ids.js used
 *   node scripts/task-ids.js --root <dir> --tasks <file> --artifact-dir <dir>
 *
 * Exit codes: 0 ok, 1 check failed, 2 cannot measure (no GitHub and no
 * --offline, or bad usage).
 */

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const TASK_LOG = 'labs/TASKS.md';
// Since 2026-12-31 (T1265) the rows live in the @creadev.org/tasks store: one
// file per lane. `labs/TASKS.md` is a pointer, so the ledger this gate reads is
// that file PLUS every lane file. README.md is the generated index (a second
// copy of every row) and is skipped, or every key would read as a duplicate.
const TASK_STORE = 'labs/tasks';
const ARTIFACT_DIRS = ['labs/reports/', 'labs/data/'];
const NONCE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const NONCE_LENGTH = 5;
const NONCE_PATTERN = '[0-9A-HJKMNP-TV-Z]{5}';
const NAMESPACE_START = 1000;
const LANE_REQUIRED_FROM = NAMESPACE_START;
const NONCE_REQUIRED_FROM = NAMESPACE_START;

const KEY_PATTERN = `T(\\d{3,})-([A-Za-z][A-Za-z0-9]*)(?:-(${NONCE_PATTERN}))?`;
const TASK_KEY_RE = new RegExp(`\\b${KEY_PATTERN}\\b`, 'g');
const TASK_ROW_RE = new RegExp(`^\\|\\s*T(\\d{3,})(?:\\s*[-\u2013]\\s*([A-Za-z][A-Za-z0-9]*))?(?:-(${NONCE_PATTERN}))?\\s*\\|`);
const TASK_KEY_LINE_RE = new RegExp(
    `^\\s*(?:\\*\\*)?Task key:?(?:\\*\\*)?\\s*\`?T(\\d{3,})-([A-Za-z][A-Za-z0-9]*)(?:-(${NONCE_PATTERN}))?\`?\\s*$`,
    'i'
);
const TASK_KEY_LINE_LOOSE_RE = /^\s*(?:\*\*)?Task key\b/i;
const TASK_NUMBER_RE = /\bT(\d{3,})\b/g;
const REPORT_ID_RE = /^T(\d{3,})/;
const DATA_ID_RE = /(?:^|[_-])t(\d{3,})(?:[_.-]|$)/i;

const LANE_ALIASES = {
    vant: 'VANT',
    security: 'SEC',
    sec: 'SEC',
    redteam: 'SEC',
    brain: 'BRAIN',
    memory: 'BRAIN',
    mesh: 'MESH',
    web: 'WEB',
    docs: 'DOCS',
    documentation: 'DOCS',
    ci: 'CI',
    perf: 'PERF',
    performance: 'PERF',
    ops: 'OPS',
    data: 'DATA',
    travel: 'TRAVEL',
    traveler: 'TRAVEL',
    gov: 'GOV',
    governance: 'GOV',
    rel: 'REL',
    release: 'REL'
};

// ==================== KEYS ====================

function canonicalLane(value) {
    if (value === null || value === undefined) return null;
    const token = String(value).trim().toLowerCase().replace(/_/g, '-').replace(/[^a-z0-9-]/g, '');
    if (!token) return null;
    return LANE_ALIASES[token] || token.toUpperCase();
}

function baseOf(key) {
    if (typeof key !== 'string' || key.split('-').length < 3) return key;
    return key.slice(0, key.lastIndexOf('-'));
}

function buildKey(number, lane, nonce) {
    const base = `T${String(number).padStart(3, '0')}-${lane}`;
    return nonce ? `${base}-${nonce}` : base;
}

function validNonce(nonce) {
    return typeof nonce === 'string'
        && nonce.length === NONCE_LENGTH
        && [...nonce].every((c) => NONCE_ALPHABET.includes(c));
}

function newNonce() {
    let out = '';
    for (let i = 0; i < NONCE_LENGTH; i++) {
        out += NONCE_ALPHABET[crypto.randomInt(0, NONCE_ALPHABET.length)];
    }
    return out;
}

// ==================== PARSE ====================

/**
 * Read task rows out of the ledger text. Two dialects are accepted, because
 * this repo's ledger is prose (`## Pass <n>` headings) rather than a table:
 *   | T1000-VANT-W4ERA | ... |            (a table row)
 *   Task key: T1000-VANT-W4ERA            (a line inside a pass entry)
 * @param {string} text
 * @returns {Array<{number:number, lane:string|null, nonce:string|null, line:number}>}
 */
function parseTaskLog(text) {
    const rows = [];
    const malformed = [];
    String(text || '').split('\n').forEach((line, index) => {
        const table = TASK_ROW_RE.exec(line);
        const keyLine = table ? null : TASK_KEY_LINE_RE.exec(line);
        const match = table || keyLine;
        if (!match) {
            // A `Task key:` line that does not parse is a finding, never
            // silence: a hand-written key with a typo would otherwise leave
            // the ledger looking keyless.
            if (TASK_KEY_LINE_LOOSE_RE.test(line)) {
                malformed.push({ line: index + 1, raw: line.trim() });
            }
            return;
        }
        rows.push({
            number: Number(match[1]),
            lane: canonicalLane(match[2]),
            nonce: match[3] ? match[3].toUpperCase() : null,
            line: index + 1
        });
    });
    return { rows, malformed };
}

function parseTaskRows(text) {
    return parseTaskLog(text).rows;
}

function rowKey(row) {
    if (!row.lane) return null;
    return buildKey(row.number, row.lane, row.nonce);
}

// ==================== COLLECT ====================

function collectLocal(root = ROOT, options = {}) {
    const tasksPath = options.tasksPath || path.join(root, TASK_LOG);
    const storeDir = options.storeDir || path.join(root, TASK_STORE);
    const artifactDirs = options.artifactDirs || ARTIFACT_DIRS;
    // Every file that carries rows: the pointer doc, then each lane file.
    const sources = [tasksPath];
    let entries = [];
    try { entries = fs.readdirSync(storeDir, { withFileTypes: true }); } catch (e) { entries = []; }
    for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith('.md') || entry.name === 'README.md') continue;
        sources.push(path.join(storeDir, entry.name));
    }
    const rows = [];
    const malformed = [];
    const texts = [];
    for (const file of sources) {
        let text = '';
        try { text = fs.readFileSync(file, 'utf8'); } catch (e) { continue; }
        const relative = path.relative(root, file).split(path.sep).join('/');
        texts.push(text);
        const parsed = parseTaskLog(text);
        for (const row of parsed.rows) rows.push({ ...row, file: relative });
        for (const bad of parsed.malformed) malformed.push({ ...bad, file: relative });
    }
    const text = texts.join('\n');
    const ids = new Set([...text.matchAll(TASK_NUMBER_RE)].map((m) => Number(m[1])));
    const keys = new Set(rows.map(rowKey).filter(Boolean));
    const artifacts = {};
    for (const relative of artifactDirs) {
        const directory = path.join(root, relative);
        let entries = [];
        try { entries = fs.readdirSync(directory, { withFileTypes: true }); } catch (e) { continue; }
        for (const entry of entries) {
            if (!entry.isFile()) continue;
            const match = REPORT_ID_RE.exec(entry.name) || DATA_ID_RE.exec(entry.name);
            if (!match) continue;
            const id = Number(match[1]);
            ids.add(id);
            (artifacts[id] = artifacts[id] || []).push(path.posix.join(relative, entry.name));
        }
    }
    return { tasksPath, storeUsed: sources.length > 1, text, rows, malformed, ids, keys, artifacts };
}

function _repoFromGit(root) {
    try {
        const { execFileSync } = require('child_process');
        const remote = execFileSync('git', ['remote', 'get-url', 'origin'], {
            cwd: root, encoding: 'utf8', timeout: 10000
        }).trim();
        const match = /github\.com[:/]([^/]+\/[^/.]+?)(?:\.git)?$/.exec(remote);
        return match ? match[1] : null;
    } catch (e) { return null; }
}

/**
 * Scan open pull requests for claimed keys. Fail-closed: a caller that cannot
 * reach GitHub gets an error unless it asked for --offline.
 *
 * Three surfaces are scanned, not two: the title, the body, AND the changed
 * files. A key claimed by an unmerged PR lives in a file nobody has merged yet
 * - a new `labs/reports/T1234_...` artifact, or a ledger row added to
 * `labs/TASKS.md` - so a titles-and-bodies scan cannot see it and `next` would
 * hand the same number to a second task. mycelium's reference allocator scans
 * changed files for exactly this reason.
 *
 * @param {{root?:string, fetchImpl?:Function, token?:string, repo?:string}} [options]
 * @returns {Promise<{prs:Array, ids:Set<number>, keys:Map<string,number>, filesScanned:number}>}
 */
async function collectGithub(options = {}) {
    const root = options.root || ROOT;
    const config = require('../lib/config');
    const network = require('../lib/network');
    const token = options.token || process.env.GITHUB_TOKEN || process.env.VANT_GITHUB_TOKEN || config.githubToken();
    if (!token) throw new Error('no GitHub token (GITHUB_TOKEN or config github.token)');
    const repo = options.repo || (config.getGithub && config.getGithub().repo) || _repoFromGit(root);
    if (!repo) throw new Error('no github.repo configured and no origin remote to read it from');
    const fetchImpl = options.fetchImpl || ((url, opts) => network.fetch(url, opts));
    const headers = {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'vant-task-ids'
    };
    const list = await fetchImpl(`https://api.github.com/repos/${repo}/pulls?state=open&per_page=100`, {
        headers, system: true, cache: false
    });
    const prs = Array.isArray(list) ? list : [];
    const ids = new Set();
    const keys = new Map();
    const scan = (text, pr) => {
        for (const match of text.matchAll(TASK_NUMBER_RE)) ids.add(Number(match[1]));
        for (const match of text.matchAll(TASK_KEY_RE)) {
            const lane = canonicalLane(match[2]);
            if (!lane) continue;
            const key = buildKey(Number(match[1]), lane, match[3] ? match[3].toUpperCase() : null);
            keys.set(key, pr.number);
        }
    };
    let filesScanned = 0;
    for (const pr of prs) {
        scan(`${pr.title || ''}\n${pr.body || ''}`, pr);
        const files = await _prFiles(fetchImpl, repo, pr.number, headers);
        filesScanned += files.length;
        for (const file of files) {
            const patch = typeof file.patch === 'string' ? file.patch.slice(0, PR_PATCH_CHARS) : '';
            scan(`${file.filename || ''}\n${patch}`, pr);
        }
    }
    return { prs, ids, keys, filesScanned };
}

/** How much of one file's diff text the scan reads. A key is a short token. */
const PR_PATCH_CHARS = 4000;

/**
 * The changed files of one open PR. A missing or unreadable list is an ERROR,
 * never an empty list: an unscanned PR is a key this allocator cannot see, and
 * silently allocating it again is the failure the scan exists to prevent.
 */
async function _prFiles(fetchImpl, repo, number, headers) {
    const files = await fetchImpl(
        `https://api.github.com/repos/${repo}/pulls/${number}/files?per_page=100`,
        { headers, system: true, cache: false }
    );
    if (!Array.isArray(files)) {
        throw new Error(`GitHub returned no file list for open PR #${number}; cannot prove its keys are unclaimed`);
    }
    return files;
}

// ==================== ALLOCATE ====================

function _highestId(state) {
    const ids = [...(state.ids || [])].filter((n) => Number.isFinite(n));
    return Math.max(NAMESPACE_START - 1, ...ids);
}

/**
 * The next free key in a lane: highest used number + 1, skipping a base already
 * claimed, with a fresh nonce. Never returns a key already in `state.keys`.
 */
function nextKey(state, lane, options = {}) {
    const canonical = canonicalLane(lane);
    if (!canonical) throw new Error('lane must not be empty');
    const usedKeys = new Set(state.keys || []);
    const usedBases = new Set([...usedKeys].map(baseOf));
    const factory = options.nonceFactory || newNonce;
    let number = _highestId(state);
    for (let attempt = 0; attempt < 1000; attempt++) {
        number += 1;
        const base = buildKey(number, canonical, null);
        if (usedBases.has(base)) continue;
        for (let tries = 0; tries < 100; tries++) {
            const nonce = String(factory()).toUpperCase();
            if (!validNonce(nonce)) {
                throw new Error(`nonce must be ${NONCE_LENGTH} Crockford Base32 characters (got ${nonce})`);
            }
            const key = buildKey(number, canonical, nonce);
            if (!usedKeys.has(key)) return key;
        }
        throw new Error('could not allocate a unique nonce');
    }
    throw new Error('could not allocate a unique number');
}

// ==================== CHECK ====================

function checkLocal(state, options = {}) {
    const laneRequiredFrom = options.laneRequiredFrom || LANE_REQUIRED_FROM;
    const nonceRequiredFrom = options.nonceRequiredFrom || NONCE_REQUIRED_FROM;
    const errors = [];
    const where = (row) => `${row.file || path.basename(state.tasksPath || TASK_LOG)}:${row.line}`;
    for (const bad of state.malformed || []) {
        errors.push(`${bad.file ? bad.file + ':' : ''}line ${bad.line} declares a malformed task key: ${bad.raw} (expected T<number>-<LANE>-<nonce>, e.g. T1000-VANT-W4ERA; allocate one with \`node scripts/task-ids.js next --lane VANT --offline\`)`);
    }
    const seen = new Map();
    const bases = new Map();
    for (const row of state.rows) {
        const key = rowKey(row);
        if (!key) {
            if (row.number >= laneRequiredFrom) {
                errors.push(`T${String(row.number).padStart(3, '0')} at ${where(row)} lacks a lane suffix (expected T<number>-<LANE>-<nonce>)`);
            }
            continue;
        }
        if (row.number >= nonceRequiredFrom && !row.nonce) {
            errors.push(`${key} at ${where(row)} lacks a nonce suffix (allocate one with \`node scripts/task-ids.js next --lane <LANE> --offline\`)`);
        }
        if (seen.has(key)) {
            errors.push(`duplicate task key ${key} at ${seen.get(key)} and ${where(row)}`);
        } else {
            seen.set(key, where(row));
        }
        const base = baseOf(key);
        if (!bases.has(base)) bases.set(base, []);
        bases.get(base).push({ key, at: where(row) });
    }
    for (const [base, entries] of [...bases].sort()) {
        if (new Set(entries.map((e) => e.key)).size > 1) {
            errors.push(`duplicate task base ${base} at ${entries.map((e) => e.at).join(', ')}; renumber one task`);
        }
    }
    const mentioned = new Set([...state.text.matchAll(TASK_NUMBER_RE)].map((m) => Number(m[1])));
    const ledgerName = state.storeUsed ? TASK_STORE : path.basename(state.tasksPath || TASK_LOG);
    for (const [id, paths] of Object.entries(state.artifacts).sort()) {
        if (!mentioned.has(Number(id))) {
            errors.push(`T${String(id).padStart(3, '0')} has artifacts but no ${ledgerName} mention: ${paths.join(', ')}`);
        }
    }
    return errors;
}

function checkGithub(state, scan, options = {}) {
    const nonceRequiredFrom = options.nonceRequiredFrom || NONCE_REQUIRED_FROM;
    const errors = [];
    const localKeys = new Set(state.rows.map(rowKey).filter(Boolean));
    const localBases = new Set([...localKeys].map(baseOf));
    const seen = new Map();
    for (const pr of scan.prs) {
        const number = pr.number;
        const text = `${pr.title || ''}\n${pr.body || ''}`;
        const declared = new Map();
        for (const match of text.matchAll(TASK_KEY_RE)) {
            const lane = canonicalLane(match[2]);
            if (!lane) continue;
            const id = Number(match[1]);
            const nonce = match[3] ? match[3].toUpperCase() : null;
            if (id >= nonceRequiredFrom && !nonce) {
                errors.push(`PR #${number} declares ${buildKey(id, lane, null)} without a nonce suffix`);
                continue;
            }
            const key = buildKey(id, lane, nonce);
            declared.set(key, baseOf(key));
        }
        if (declared.size === 0) {
            errors.push(`PR #${number} title/body has no canonical T###-LANE key`);
        }
        for (const [key, base] of [...declared].sort()) {
            if (localKeys.has(key)) {
                errors.push(`PR #${number} declares ${key}, already used in the task ledger`);
            } else if (localBases.has(base)) {
                errors.push(`PR #${number} declares ${base}, whose base is already used in the task ledger; renumber one task`);
            }
            if (seen.has(key) && seen.get(key) !== number) {
                errors.push(`PR #${number} and PR #${seen.get(key)} both declare ${key}`);
            }
            seen.set(key, number);
        }
    }
    return errors;
}

// ==================== CLI ====================

function parseArgs(argv) {
    const args = { _: [], artifactDirs: [] };
    const takes = new Set(['--root', '--tasks', '--artifact-dir', '--lane',
        '--lane-required-from', '--nonce-required-from']);
    for (let i = 0; i < argv.length; i++) {
        const token = argv[i];
        if (takes.has(token)) {
            const value = argv[++i];
            if (value === undefined || String(value).trim() === '' || String(value).startsWith('--')) {
                throw new Error(`${token} needs a value (run: node scripts/task-ids.js next --lane VANT --offline)`);
            }
            if (token === '--artifact-dir') args.artifactDirs.push(value);
            else if (token === '--root') args.root = value;
            else if (token === '--tasks') args.tasks = value;
            else if (token === '--lane') args.lane = value;
            else if (token === '--lane-required-from' || token === '--nonce-required-from') {
                const n = Number(value);
                if (!Number.isInteger(n) || n < 0) {
                    throw new Error(`${token} needs a non-negative whole number (got ${JSON.stringify(String(value))})`);
                }
                if (token === '--lane-required-from') args.laneRequiredFrom = n;
                else args.nonceRequiredFrom = n;
            }
        } else if (token === '--offline' || token === '--github' || token === '--json') {
            args[token.slice(2)] = true;
        } else if (token.startsWith('--')) {
            throw new Error(`unknown argument ${token} (usage: node scripts/task-ids.js <next|check|used> [--offline] [--json])`);
        } else {
            args._.push(token);
        }
    }
    return args;
}

async function main(argv) {
    let args;
    try {
        args = parseArgs(argv);
    } catch (e) {
        console.error(e.message);
        return 2;
    }
    const command = args._[0];
    const root = args.root ? path.resolve(args.root) : ROOT;
    const state = collectLocal(root, {
        tasksPath: args.tasks ? path.resolve(root, args.tasks) : undefined,
        artifactDirs: args.artifactDirs.length ? args.artifactDirs : undefined
    });

    if (command === 'next') {
        if (!args.lane) {
            console.error('next needs --lane <LANE>, for example: node scripts/task-ids.js next --lane VANT --offline');
            return 2;
        }
        if (!args.offline) {
            try {
                const scan = await collectGithub({ root });
                for (const id of scan.ids) state.ids.add(id);
                for (const key of scan.keys.keys()) state.keys.add(key);
            } catch (e) {
                console.error(`ERROR: GitHub scan failed (${e.message}); rerun with --offline to allocate from local files only`);
                return 2;
            }
        }
        const key = nextKey(state, args.lane);
        if (args.json) {
            console.log(JSON.stringify({
                task_key: key,
                base_key: baseOf(key),
                nonce: key.slice(key.lastIndexOf('-') + 1),
                lane: canonicalLane(args.lane),
                used_max: _highestId(state)
            }, null, 2));
        } else {
            console.log(key);
        }
        return 0;
    }

    if (command === 'used') {
        console.log(`T${_highestId(state)}`);
        return 0;
    }

    if (command !== 'check') {
        console.error('Unknown or missing command' + (command ? `: ${command}` : '') + '.');
        console.error('Usage: node scripts/task-ids.js <next|check|used> [options]');
        console.error('Run: node scripts/task-ids.js check --offline');
        return 2;
    }

    const errors = checkLocal(state, args);
    if (args.github) {
        try {
            errors.push(...checkGithub(state, await collectGithub({ root }), args));
        } catch (e) {
            errors.push(`GitHub scan failed: ${e.message}`);
        }
    }
    if (errors.length === 0) {
        console.log(`TASK IDS: PASS (${state.rows.length} key row(s), highest T${_highestId(state)})`);
        return 0;
    }
    console.error(`TASK IDS: FAIL (${errors.length} finding(s))`);
    for (const error of errors) console.error(`  ${error}`);
    console.error('Fix the rows above, then rerun: node scripts/task-ids.js check --offline');
    return 1;
}

module.exports = {
    ROOT,
    TASK_LOG,
    TASK_STORE,
    ARTIFACT_DIRS,
    NONCE_ALPHABET,
    NONCE_LENGTH,
    NAMESPACE_START,
    LANE_REQUIRED_FROM,
    NONCE_REQUIRED_FROM,
    canonicalLane,
    baseOf,
    buildKey,
    validNonce,
    newNonce,
    parseTaskLog,
    parseTaskRows,
    rowKey,
    collectLocal,
    collectGithub,
    nextKey,
    checkLocal,
    checkGithub
};

if (require.main === module) {
    main(process.argv.slice(2)).then((code) => process.exit(code)).catch((e) => {
        console.error(e && e.stack ? e.stack : e);
        process.exit(2);
    });
}
