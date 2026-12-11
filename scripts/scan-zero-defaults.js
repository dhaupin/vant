#!/usr/bin/env node
'use strict';

/**
 * Zero-default scan: `x || 1000` turns a deliberate 0 into the default.
 *
 * The bug class is a knob whose zero is a real value. `defaultBudget: 0` is
 * leisure's token-play gate ("only explicitly funded identities pass"), so
 * `options.defaultBudget || 1000` inside escrow flipped that gate OPEN: the
 * instance answered `{ allowed: true, available: 1000 }` for an identity that
 * was supposed to have nothing. `maxHolds: 0` admitted 100 holds the same way.
 * `||` collapses 0 with absent, empty string and NaN, so the operator's "none"
 * becomes the default - the opposite of the intent, silently.
 *
 *   node scripts/scan-zero-defaults.js            # human output, exit 1 on a finding
 *   node scripts/scan-zero-defaults.js --json     # machine output
 *   node scripts/scan-zero-defaults.js --dir <d>  # scan another tree (repeatable)
 *
 * What it flags
 *   `LHS || <positive number>` and `LHS || true|false` where a name in LHS
 *   (an identifier or a quoted config key) has a word naming a knob whose zero
 *   is meaningful: budget, cap, limit, max, min, ttl, timeout, threshold, quota.
 *   The same fallback in identifier form (`x.max || defaults.max`) is flagged
 *   when the fallback name is itself such a knob.
 *
 * What it does not flag (each is honest, not a loophole)
 *   `|| 0`            zero is the fallback, so zero is already the answer
 *   `|| 'text'`       a message default, not a numeric knob
 *   `|| []` / `|| {}` an empty container
 *   `settleListing`   cue words are WHOLE words: no `ttl` inside `seTTListing`
 *   lib/vendor/       a copied upstream body, declared and pinned in VENDOR.json
 *
 * `_numOr(value, fallback)` in lib/escrow.js is the shape this scan asks for:
 * it treats `undefined`/`null` as absent and keeps 0.
 */

const fs = require('fs');
const path = require('path');

// A WORD of the name must be a knob word. Substring matching was a trap:
// `settleListing` contains "ttl" across `seTTListing`, so the scan flagged a
// trade counter. camelCase, snake_case and acronym runs all split into words.
const CUE_WORDS = new Set(['budget', 'cap', 'limit', 'max', 'min', 'ttl', 'timeout', 'threshold', 'quota']);

function cueWord(ident) {
    // `defaultTTL` is ["default","TTL"], not ["default","T","T","L"] (that
    // dropped `ttl`, and `cacheTTL` slipped past the scan).
    const words = String(ident).match(/[A-Z]+(?![a-z])|[A-Z]?[a-z]+|\d+/g) || [];
    return words.find((w) => CUE_WORDS.has(w.toLowerCase())) || null;
}

const FALLBACK = /\|\|\s*(?:(\d+(?:\.\d+)?)|(true|false)|([A-Za-z_$][\w$]*(?:\.[\w$]+)*))/g;

/**
 * Reviewed decisions, keyed by file + the knob name (not by line, so a shifted
 * line does not resurrect a decision, and a new use of the same knob in another
 * file still fails). Every entry MUST match a live hit: a stale entry fails.
 *
 *   decision 'ok'       0 is not a posture this knob offers here (a parse
 *                       fallback, a length/page ceiling, a guard beside it)
 *   decision 'deferred' 0 IS a real intent and `||` swallows it - a genuine
 *                       offender, reported, fix belongs in lib/ (`??`/`_numOr`)
 */
const ALLOW = [
    // ---- parse fallbacks: a malformed override takes the documented default
    { file: 'bin/agora.js', key: 'timeout', decision: 'ok', why: 'parseInt flag fallback; 0 would mean "no deadline", which the CLI does not offer' },
    { file: 'bin/mesh-status.js', key: 'VANT_MESH_TIMEOUT', decision: 'ok', why: 'parseInt env fallback; a deadline of 0 is not a supported posture' },
    { file: 'bin/notices.js', key: 'VANT_MESH_TIMEOUT', decision: 'ok', why: 'parseInt env fallback; a deadline of 0 is not a supported posture' },
    { file: 'lib/auth.js', key: 'VANT_AUTH_LOCKOUT_CAP', decision: 'ok', why: 'parseInt env fallback inside Math.max(100, ...); the floor is the posture' },
    { file: 'lib/agora-sync.js', key: 'maxTopicLength', decision: 'ok', why: 'parseInt fallback for a length cap' },
    { file: 'lib/agora-sync.js', key: 'timeoutMs', decision: 'ok', why: 'parseInt fallback for a call deadline' },
    { file: 'lib/agora-sync.js', key: 'maxPulls', decision: 'ok', why: 'parseInt fallback for a pull count, floored at 1 beside it' },
    { file: 'lib/agora-sync.js', key: 'minQuorum', decision: 'ok', why: 'parseInt fallback for a quorum floor; 0 quorum is not a vote' },
    { file: 'lib/consensus.js', key: 'minQuorum', decision: 'ok', why: 'parseInt fallback for a quorum floor; 0 quorum is not a vote' },
    { file: 'lib/consensus.js', key: 'maxVotes', decision: 'ok', why: 'rate ceiling beside it; a 0 vote budget is not a posture' },
    { file: 'lib/consensus.js', key: 'max', decision: 'ok', why: 'parseInt batch bound; 0 would do no work while claiming a pass' },
    // ---- ceilings where 0 would refuse or disable everything, by design
    { file: 'lib/connectors/gitea.js', key: 'limit', decision: 'ok', why: 'page size; 0 results is not a page' },
    { file: 'lib/mcp.js', key: 'max', decision: 'ok', why: 'protocol result cap; 0 results is not a response' },
    { file: 'lib/network.js', key: 'maxBodyChars', decision: 'ok', why: 'a 0 body cap would refuse every response' },
    { file: 'lib/network.js', key: 'circuitThreshold', decision: 'ok', why: 'a 0 failure threshold would open the circuit on every call' },
    { file: 'lib/vaf.js', key: 'maxRequestsPerMinute', decision: 'ok', why: 'validation ceiling; the default is the documented posture' },
    { file: 'lib/vaf.js', key: 'maxRequestsPerHour', decision: 'ok', why: 'validation ceiling; the default is the documented posture' },
    { file: 'lib/vaf.js', key: 'maxBurst', decision: 'ok', why: 'validation ceiling; the default is the documented posture' },
    { file: 'lib/vaf.js', key: 'maxStringLength', decision: 'ok', why: 'validation ceiling; 0 would reject every payload' },
    { file: 'lib/vaf.js', key: 'maxDepth', decision: 'ok', why: 'validation ceiling; 0 would reject every object' },
    { file: 'lib/vaf.js', key: 'maxArrayLength', decision: 'ok', why: 'validation ceiling; 0 would reject every array' },
    { file: 'lib/vaf.js', key: 'maxPathLength', decision: 'ok', why: 'validation ceiling; 0 would reject every path' },
    { file: 'lib/qos.js', key: 'threshold', decision: 'ok', why: 'a 0 threshold trips the circuit on every call' },
    { file: 'lib/event.js', key: 'max', decision: 'ok', why: 'the Math.max(1, ...) beside it fixes the floor; `|| 1` only replaces NaN' },
    { file: 'lib/tempo.js', key: 'minMs', decision: 'ok', why: 'a floor: the Math.max(1000, ...) beside it enforces the minimum' },
    { file: 'lib/resolution.js', key: 'limit', decision: 'ok', why: 'page size; the default is the documented page' },
    // ---- deferred: 0 is a real intent and `||` swallows it (reported to PM)
    { file: 'bin/qc.js', key: 'timeoutMs', decision: 'deferred', why: '0 would mean "no deadline"; `??` keeps it' },
    { file: 'lib/compute.js', key: 'timeout', decision: 'deferred', why: '0 would mean "no deadline"; `??` keeps it' },
    { file: 'lib/connectors/base.js', key: 'timeout', decision: 'deferred', why: '0 would mean "no deadline"; `??` keeps it' },
    { file: 'lib/connectors/node.js', key: 'timeout', decision: 'deferred', why: '0 would mean "no deadline"; `??` keeps it' },
    { file: 'lib/connectors/rust.js', key: 'timeout', decision: 'deferred', why: '0 would mean "no deadline"; `??` keeps it' },
    { file: 'lib/connectors/sidecar.js', key: 'timeout', decision: 'deferred', why: '0 would mean "no deadline"; `??` keeps it' },
    { file: 'lib/consensus.js', key: 'threshold', decision: 'deferred', why: 'a 0 acceptance threshold is "any vote passes"; `?? 0.51` keeps it' },
    { file: 'lib/escrow.js', key: 'circuitTimeout', decision: 'deferred', why: '0 would mean "no circuit deadline"; `??` keeps it' },
    { file: 'lib/escrow.js', key: 'quotaWindow', decision: 'deferred', why: '0 window is a distinct intent; `??` keeps it' },
    { file: 'lib/event.js', key: 'maxListeners', decision: 'deferred', why: 'Node reads 0 listeners as UNLIMITED, so `|| 100` turns "no cap" into a cap' },
    { file: 'lib/mcp.js', key: 'limit', decision: 'deferred', why: 'a caller asking for 0 rows gets 200; `??` keeps the request' },
    { file: 'lib/node-registry.js', key: 'timeout', decision: 'deferred', why: '0 would mean "no deadline"; `??` keeps it' },
    { file: 'lib/recursion.js', key: 'maxDepth', decision: 'deferred', why: 'depth 0 is "no recursion allowed"; `|| 10` grants ten levels' },
    { file: 'lib/sandbox.js', key: 'circuitTimeout', decision: 'deferred', why: '0 would mean "no circuit deadline"; `??` keeps it' },
    { file: 'lib/sandbox.js', key: 'timeout', decision: 'deferred', why: '0 would mean "no deadline"; `??` keeps it' },
    { file: 'lib/server.js', key: 'maxAge', decision: 'deferred', why: 'maxAge 0 is "do not cache"; `|| 86400` caches for a day' },
    { file: 'lib/server.js', key: 'ttl', decision: 'deferred', why: 'ttl 0 is "expire at once"; `|| 3600000` keeps it an hour' },
    { file: 'lib/server.js', key: 'requestTimeout', decision: 'deferred', why: '0 would mean "no deadline"; `??` keeps it' },
    { file: 'lib/tmp.js', key: 'maxFiles', decision: 'deferred', why: 'maxFiles 0 is "keep none"; `|| 100` keeps a hundred' },
    { file: 'lib/watch.js', key: 'maxFailures', decision: 'deferred', why: 'maxFailures 0 is "give up at once"; `|| 3` hides it' },
    { file: 'lib/watch.js', key: 'maxRetries', decision: 'deferred', why: 'maxRetries 0 is "do not retry"; `|| 5` retries five times' },
    // ---- already migrated, kept as live examples of the target shape
    { file: 'lib/network.js', key: 'cacheTTL', decision: 'deferred', why: 'cacheTTL 0 is "do not cache"; `|| 60000` caches a minute' },
    { file: 'lib/network.js', key: 'circuitTimeout', decision: 'deferred', why: '0 would mean "no circuit deadline"; `??` keeps it' },
    { file: 'lib/cache.js', key: 'maxSize', decision: 'deferred', why: 'maxSize 0 is "cache nothing"; `|| 1000` caches a thousand' },
    { file: 'lib/cache.js', key: 'defaultTTL', decision: 'deferred', why: 'defaultTTL 0 is "expire at once"; `|| 3600000` keeps it an hour' },
    { file: 'lib/qos.js', key: 'timeout', decision: 'deferred', why: '0 would mean "no deadline"; `??` keeps it' },
    { file: 'lib/search.js', key: 'limit', decision: 'ok', why: 'result cap held at >= 1 by Math.max(1, ...)' },
    // ---- the identifier shape (`x.ttl || DEFAULT_TTL`), same law
    { file: 'bin/changelog.js', key: 'limit', decision: 'ok', why: 'parseInt fallback floored by Math.max(1, ...)' },
    { file: 'lib/agora-sync.js', key: 'maxAgeMs', decision: 'ok', why: 'parseInt fallback floored at 60s by Math.max' },
    { file: 'lib/genesis.js', key: 'timeoutMs', decision: 'ok', why: 'parseInt fallback for a hello deadline' },
    { file: 'lib/notices.js', key: 'timeoutMs', decision: 'ok', why: 'parseInt fallback for a pull deadline' },
    { file: 'lib/settlement.js', key: 'timeoutMs', decision: 'ok', why: 'parseInt fallback inside Math.min(..., 60000)' },
    { file: 'lib/traveler.js', key: 'timeoutMs', decision: 'ok', why: 'parseInt fallback inside Math.max(..., 250)' },
    { file: 'lib/cache.js', key: 'ttl', decision: 'deferred', why: 'ttl 0 is "expire at once"; `||` keeps the config default' },
    { file: 'lib/memory.js', key: 'ttl', decision: 'deferred', why: 'ttl 0 is "no expiry from this call"; `||` restores DEFAULT_TTL' },
    { file: 'lib/sandbox.js', key: 'limit', decision: 'deferred', why: 'a 0 spend limit is "spend nothing"; `|| this.budget` grants the whole budget' },
    { file: 'lib/shell.js', key: 'timeout', decision: 'deferred', why: '0 would mean "no deadline"; `|| DEFAULT_TIMEOUT` restores 30s' },
    { file: 'lib/sidecar.js', key: 'startTimeout', decision: 'deferred', why: '0 would mean "no start deadline"; `||` restores START_TIMEOUT' },
    { file: 'lib/sudo.js', key: 'ttl', decision: 'deferred', why: 'a 0 sudo ttl means "expired at once"; `|| policy.maxTTL` extends the grant' },
];

const IDENT = /[A-Za-z_$][\w$]*/g;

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

/**
 * The whole expression before `||` - what the fallback is guarding.
 * Walks back with paren depth, so `parseInt(process.env.VANT_AUTH_LOCKOUT_CAP, 10)
 * || 1000` keeps the name that identifies the knob.
 */
function leftOperand(line, index) {
    const start = Math.max(0, index - 220);
    let depth = 0;
    let cut = start;
    for (let i = index - 1; i >= start; i--) {
        const ch = line[i];
        if (ch === ')') { depth++; continue; }
        if (ch === '(') { if (depth === 0) { cut = i + 1; break; } depth--; continue; }
        if (depth === 0 && ',;=?:&|{[}'.includes(ch)) { cut = i + 1; break; }
        if (depth === 0 && line.slice(Math.max(start, i - 5), i + 1) === 'return') { cut = i + 1; break; }
    }
    return line.slice(cut, index).trim();
}

/**
 * The last name in the operand that names a zero-meaningful knob.
 * Both identifiers (`options.maxHolds`) and quoted config keys
 * (`config.get('network.cacheTTL')`) count: the key is the knob.
 */
function knobKey(operand) {
    let best = null;
    let m;
    IDENT.lastIndex = 0;
    while ((m = IDENT.exec(operand)) !== null) {
        if (cueWord(m[0]) && (!best || m.index > best.index)) best = { index: m.index, key: m[0] };
    }
    const QUOTED = /['"`]([\w.-]+)['"`]/g;
    while ((m = QUOTED.exec(operand)) !== null) {
        const segment = m[1].split('.').pop();
        if (cueWord(segment) && (!best || m.index > best.index)) best = { index: m.index, key: segment };
    }
    return best ? best.key : null;
}

/**
 * Scan source text. Pure: no fs, no process - the test drives this directly.
 * @returns {Array<{line:number,key:string,fallback:string,expr:string}>}
 */
function scanText(text) {
    const hits = [];
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (/^\s*(\*|\/\/)/.test(line)) continue;          // comment prose
        FALLBACK.lastIndex = 0;
        let m;
        while ((m = FALLBACK.exec(line)) !== null) {
            const fallback = m[1] !== undefined ? m[1] : m[2] !== undefined ? m[2] : m[3];
            if (fallback === '0') continue;                 // zero is already the answer
            if (m[3] !== undefined) {
                // An identifier after `||` is usually a LOGICAL OR between two
                // conditions (`if (!Number.isInteger(ttlMs) || ttlMs < 0)`), not
                // a default. A default's fallback ENDS the expression, so
                // require a terminator - `,` `;` `)` `}` `]` or end of line.
                if (!cueWord(fallback.split('.').pop())) continue;
                const after = line.slice(m.index + m[0].length);
                if (!/^\s*([,;)\]}]|$)/.test(after)) continue;
            }
            const operand = leftOperand(line, m.index);
            const key = knobKey(operand);
            if (!key) continue;
            hits.push({ line: i + 1, key, fallback, expr: line.trim() });
        }
    }
    return hits;
}

function allowFor(file, key) {
    return ALLOW.find((a) => a.file === file && a.key === key) || null;
}

function scan(target = path.resolve(__dirname, '..'), dirs = ['lib', 'bin']) {
    const vendored = vendoredFiles(target);
    const findings = [];
    const allowed = [];
    for (const abs of listJsFiles(target, dirs)) {
        const file = path.relative(target, abs).split(path.sep).join('/');
        if (file.startsWith('lib/vendor/')) continue;       // copied body, pinned by hash
        if (vendored.has(file)) continue;
        let text;
        try { text = fs.readFileSync(abs, 'utf8'); } catch (_e) { continue; }
        for (const hit of scanText(text)) {
            const entry = allowFor(file, hit.key);
            const row = { file, ...hit, decision: entry ? entry.decision : null, why: entry ? entry.why : null };
            (entry ? allowed : findings).push(row);
        }
    }
    return { findings, allowed };
}

function staleAllowEntries(allowed) {
    return ALLOW.filter((a) => !allowed.some((r) => r.file === a.file && r.key === a.key));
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
    const { findings, allowed } = scan(target, dirs.length ? dirs : ['lib', 'bin']);
    // Stale entries are a property of THIS repo's allow-list, so they are only
    // checked when this repo is the target. A fixture tree has none of these
    // files and would report every entry as stale.
    const repoScan = target === path.resolve(__dirname, '..') && dirs.length === 0;
    const stale = repoScan ? staleAllowEntries(allowed) : [];
    const deferred = allowed.filter((r) => r.decision === 'deferred');

    if (json) {
        process.stdout.write(JSON.stringify({ findings, deferred, allowed: allowed.length - deferred.length, stale }, null, 2) + '\n');
    } else {
        console.log('\nzero-default scan: `||` on a budget/cap/limit/ttl knob (0 is a value)\n');
        for (const f of findings) {
            console.log(`  ✗ ${f.file}:${f.line}  ${f.key} || ${f.fallback}`);
            console.log(`      ${f.expr}`);
        }
        for (const s of stale) console.log(`  ✗ stale allow entry: ${s.file} ${s.key} matched nothing`);
        if (deferred.length) {
            console.log('\n  deferred offenders (allowed, fix is `??` in lib/):');
            for (const d of deferred) console.log(`  · ${d.file}:${d.line}  ${d.key} || ${d.fallback}`);
        }
        console.log(`\n  ${findings.length} finding(s), ${allowed.length - deferred.length} reviewed ok, ${deferred.length} deferred, ${stale.length} stale\n`);
    }
    process.exit(findings.length || stale.length ? 1 : 0);
}

module.exports = { scan, scanText, staleAllowEntries, ALLOW, knobKey, leftOperand };

if (require.main === module) main();
