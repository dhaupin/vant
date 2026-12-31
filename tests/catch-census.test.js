#!/usr/bin/env node
/**
 * Empty-catch census (the swallow map, made checkable).
 *
 * The repo keeps finding bugs behind an empty `catch (e) {}`: a capability
 * refusal swallowed in `onboard`/`config`, a comment-only catch that hid the
 * same shape, a `ReferenceError` eaten by `brain.js` evolution. A census of
 * lib/ + bin/ on 2026-12-04 found 576 swallow-shaped catches — every one now
 * documented in place (a comment IN the catch body says why the swallow is
 * safe) — and 9 where the `try` body performs an AWAITED WRITE.
 *
 * That last class is the one that hides bugs: the work is durable, the failure
 * is invisible, and the caller is told it succeeded. These pins hold it:
 *
 *   C1  every high-risk swallow (awaited write, no probe/parse) explains
 *       itself INSIDE the catch body or is on the allowlist WITH A REASON
 *       (a comment above the try is not enough: the swallow is the catch)
 *   C2  the total undocumented swallows do not grow past the recorded census
 *   M1  memory.state() reports persisted:false and audits when the durable
 *       write fails (it used to say success and drop the receipt)
 *   M2  memory.forget() does the same — the tombstone IS the delete's receipt
 *   M3  control: a successful write keeps the exact old shape (no `persisted`)
 *
 * Run: node tests/catch-census.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');

// Hermetic: the writes below land in this suite's own brain.
require('./scratch-brain').scratchBrain('rb-catch-census');

const results = { passed: 0, failed: 0 };
async function test(name, fn) {
    try {
        await fn();
        results.passed++;
        console.log('  ✓ ' + name);
    } catch (e) {
        results.failed++;
        console.log('  ✗ ' + name + ': ' + e.message);
    }
}

// ==================== the scan ====================

function walk(dir, out = []) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, ent.name);
        if (ent.isDirectory()) {
            if (ent.name === 'node_modules' || ent.name.startsWith('.')) continue;
            walk(p, out);
        } else if (ent.name.endsWith('.js')) {
            out.push(p);
        }
    }
    return out;
}

const stripComments = (s) => s.replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');

function closeBrace(s, open) {
    let depth = 0;
    for (let j = open; j < s.length; j++) {
        if (s[j] === '{') depth++;
        else if (s[j] === '}') { depth--; if (depth === 0) return j; }
    }
    return -1;
}

// A DURABLE write, named by its callee shape. The first version matched the
// bare words (`persist` matched "persistence", `set(` matched a cache set) and
// missed the one row that matters (`getBrain().write(`), so the list was noise
// plus a blind spot. Grade the call, not the vocabulary.
const WRITE = /\.write\(|\.state\(|\bsave\(|\bpersist\b|atomicWrite/;
// A comment that mentions save() is not a write (habitat's restore says
// "see save()" in prose). Grade the code the try body runs.
const writesIn = (body) => WRITE.test(stripComments(body));

function scan() {
    const rows = [];
    for (const f of ['lib', 'bin'].flatMap((d) => walk(path.join(ROOT, d)))) {
        const src = fs.readFileSync(f, 'utf8');
        const lines = src.split('\n');
        const re = /\bcatch\s*(?:\([^)]*\))?\s*\{/g;
        let m;
        while ((m = re.exec(src))) {
            const open = src.indexOf('{', m.index);
            const close = closeBrace(src, open);
            if (close < 0) continue;
            const body = src.slice(open + 1, close);
            if (stripComments(body).trim() !== '') continue; // not a swallow

            const line = src.slice(0, m.index).split('\n').length;
            const tryIdx = src.lastIndexOf('try', m.index);
            let tryBody = '';
            if (tryIdx >= 0) {
                const tOpen = src.indexOf('{', tryIdx);
                const tClose = closeBrace(src, tOpen);
                if (tClose > 0) tryBody = src.slice(tOpen + 1, tClose);
            }
            const above = lines.slice(Math.max(0, line - 3), line - 1).map((s) => s.trim()).filter(Boolean);
            const commented = /\/\/|\/\*/.test(body) || above.some((s) => s.startsWith('//') || s.startsWith('*') || s.startsWith('/*') || s.endsWith('*/'));
            const commentedInPlace = /\/\/|\/\*/.test(body);
            rows.push({
                file: path.relative(ROOT, f).split(path.sep).join('/'),
                line,
                body,
                tryBody,
                commented,
                commentedInPlace,
                awaits: /\bawait\b/.test(tryBody),
                writes: writesIn(tryBody),
                probe: /require\s*\(|typeof\s+\w+/.test(tryBody) && stripComments(tryBody).trim().split('\n').length <= 3,
                parse: /JSON\.parse|decodeURIComponent|Number\(|parseFloat|parseInt|new URL|Buffer\.from/.test(tryBody),
            });
        }
    }
    return rows;
}

// The one survivor of the high-risk class, with the reason it stays.
const ALLOW = [
    {
        file: 'lib/forum.js',
        marker: 'forum:invite:',
        reason: 'the in-process invites map + event.emit are the live path; the brain row is a cross-process RECOVERY copy, so its loss is a restart-time miss rather than a wrong answer now — candidate for an audit line next pass',
    },
    {
        file: 'lib/memory.js',
        marker: 'brain.load(loadName',
        reason: 'read path: a missing/corrupt row returns null by contract (the learn-layout fallback below it depends on that), and a read cannot leave a durable claim behind',
    },
    {
        file: 'lib/pipeline.js',
        marker: 'mcp.stop()',
        reason: 'runtimeStop() must let shutdown proceed; the failing layer is discarded on the next line and there is no caller that could act on a refusal',
    },
];

// Re-measured 2026-12-02: the tree had already drifted to 604 against wave 3's
// recorded 576 before this pass, and the door-honesty fix adds the 605th - the
// fault log in lib/mcp.js's door catch ("a fault log never masks the
// response", the same idiom lib/server.js already carries). Re-baselined to
// the measurement rather than leaving the ratchet 5% loose.
// 2026-12-12 re-baseline, to the measurement: 638, not to the 5% slack. The
// new rows are the wins of rounds 84-85, each with its reason in the catch:
// lib/model-provenance.js (a pin file that cannot be read answers `unreadable`,
// it does not crash the caller's audit write), the daily-window read in
// lib/escrow.js (an untrusted clock refuses the window, it does not open a new
// day), and the layout-marker read in lib/migrations.js. C1 still passes at
// zero undocumented awaited-write swallows, and UNDOCUMENTED_MAX stays 0.
// 2026-12-14 re-baseline, to the measurement: 691, not to the 5% slack. The
// new row is the durable-truth read in lib/encrypt.js `nonceUsage()` (a store
// that cannot be read answers `durable:null`, it does not claim "no sequences
// issued"). Round 100 left the constant at 690, so the band hid one site.
// 2026-12-28 re-baseline, to the measurement: 726, not to the 5% slack. Wave
// v10 adds documented catches around the consensus legacy-ballot policy
// (lib/consensus.js), memory CAS intent recovery (lib/memory.js), model
// provenance signing helpers (lib/model-provenance.js), and init/model CLI
// key-file reads (bin/init.js, bin/model.js). Every new catch explains why it
// is safe or returns a typed verdict, C1 passes, and UNDOCUMENTED_MAX stays 0.
// 2026-12-30 re-baseline, to the measurement: 782, not to the 5% slack. Wave
// v23 adds documented catches around per-key memory locks, audit verify's
// locked snapshot/fallback, WAL-scrub fast path, backup temp sweep, atomic
// temp cleanup and corrupt-memory quarantine; UNDOCUMENTED_MAX stays 0.
const CENSUS_TOTAL = 782;          // swallow-shaped catches measured 2026-12-30 (wave v23)
// Wave 3 documented the last 32 in place (each catch body now says why the
// swallow is safe), so the budget is ZERO: a new bare `catch {}` fails C2 and
// has to either explain itself or be added here with a reason.
const UNDOCUMENTED_MAX = 0;          // uncommented, non-probe, non-parse sites

// The evidence file: what the census names, why each row is in or out, and the
// three run-time shapes measured on the tree (not guessed from the source).
function report(rows, highRisk) {
    const named = highRisk.map((r) => `${r.file}:${r.line}`);
    const byLine = (f, l) => rows.find((r) => r.file === f && r.line === l);
    const says = (f, l, what) => {
        const row = byLine(f, l);
        return row ? `| \`${f}:${l}\` | ${what} | ${row.commentedInPlace ? 'yes' : '**no**'} |` : '';
    };
    return `# The swallow census, re-measured 2026-12-31

Read-only measurement. Nothing here is a fix; it is the list and the receipts a
durability pass starts from.

## Counts

| | rows | which |
|---|---|---|
| before (loose token) | 6 | \`forum.js:969\`, \`habitat.js:1395\`, \`habitat.js:1471\`, \`nature.js:234\`, \`nature.js:323\`, \`vant.js:865\` |
| after (callee token) | ${highRisk.length} | ${named.join(', ')} |
| swallows total | ${rows.length} | unchanged: the token picks the LIST, not the count |

The loose token matched the bare words, so \`persistence.recall(\` and a cache
\`set(\` counted as writes, a comment saying "see save()" counted as a write, and
\`getBrain().write(\` counted as nothing. The token is now
\`\\.write\\(|\\.state\\(|\\bsave\\(|\\bpersist\\b|atomicWrite\` applied to the
try body with comments stripped.

## The rows, and whether a person would see a wrong answer

| row | what the try body does | documented in place |
|---|---|---|
${says('lib/vant.js', 842, '**a real durable write** — \`getBrain().write(\` — and the call still returns \`{ success: true }\`')}
${says('lib/nature.js', 234, 'a real durable write — \`this.save()\` on a spark')}
${says('lib/forum.js', 969, 'a real durable write — \`brain.write("forum:invite:…")\` that **no reader anywhere consumes**')}
${says('lib/context.js', 564, '**a store read**, still flagged: \`memory.state(key, undefined)\` is the get form of the same call (known noise, next pass)')}

Ranking for the daylight fix, worst first: \`vant.js:842\` (a success claim over a
failed durable write, in a documented API), \`habitat.js:1471\` + \`habitat.js:1395\`
(a read failure becomes an empty model, and the next write persists the emptiness —
both leave the list with this token because their try bodies read the store),
\`nature.js:234\` (a dropped beat, self-healing), \`forum.js:969\` (write-only row).

## The three run-time shapes measured

1. **A retryable throw, swallowed into an absence.** \`brain.load\` raises
   \`BRAIN_CIRCUIT_OPEN\` (retryable) when the load circuit is open; \`vant.remember(key)\`
   catches it and returns \`undefined\` — the same answer as "never stored".
2. **A typed refusal rethrown, then eaten one layer up.** \`_readStateEntry\`
   deliberately rethrows \`E_CLOCK_UNTRUSTED\`; \`habitat.restore()\` and \`habitat.save()\`
   catch everything, so the refusal becomes "no saved state" and "merge skipped".
3. **A corrupt row that never enters a catch at all.** \`_readStateEntry\` returns
   \`null\` on a parse failure, so an unreadable \`_habitat\` row reads as absent, no
   catch fires, and the next whole-snapshot save writes the seed over it. Fixing the
   two catches does not close this shape; that is the has()/null seam in
   \`lib/memory.js\`.
`;
}

(async () => {
    const rows = scan();
    const highRisk = rows.filter((r) => r.awaits && r.writes && !r.probe && !r.parse);

    await test('C1: every awaited-write swallow is documented or allowlisted with a reason', () => {
        const unexplained = highRisk.filter((r) => {
            if (r.commentedInPlace) return false;
            return !ALLOW.some((a) => a.file === r.file && r.tryBody.includes(a.marker) && a.reason);
        });
        assert.strictEqual(unexplained.length, 0,
            'undocumented durable-work swallows: ' + unexplained.map((r) => r.file + ':' + r.line).join(', '));
    });

    await test('C2: undocumented swallows do not grow past the recorded census', () => {
        const undocumented = rows.filter((r) => !r.commented && !r.probe && !r.parse);
        assert.ok(rows.length <= CENSUS_TOTAL * 1.05,
            `swallow count grew to ${rows.length} (census ${CENSUS_TOTAL}): inspect the new ones`);
        assert.ok(undocumented.length <= UNDOCUMENTED_MAX,
            `undocumented swallows: ${undocumented.length} > ${UNDOCUMENTED_MAX} — new: ` +
            undocumented.slice(UNDOCUMENTED_MAX).map((r) => r.file + ':' + r.line).join(', '));
    });

    // ==================== the token's own pins ====================
    // The list is only useful if the token names the CALL. Before this pass the
    // token matched the bare words, so `persistence.recall(` counted as a write,
    // a cache `set(` counted as a write, a comment saying "see save()" counted
    // as a write, and `getBrain().write(` counted as nothing. W2/W3/W4 fail on
    // that token; W1 is the row it dropped.

    await test('W1: a stub row with a real durable write is flagged', () => {
        assert.strictEqual(writesIn("await getBrain().write('memory', key + '.md', content);"), true,
            'getBrain().write( is the row this pass exists for');
        assert.strictEqual(writesIn("await this.save();"), true);
        assert.strictEqual(writesIn("await memory.state(key, value, { ttl });"), true);
        assert.strictEqual(writesIn("await atomicWriteFile(p, body);"), true);
    });

    await test('W2: a stub row that only READS the store is not flagged', () => {
        assert.strictEqual(writesIn("await this.persistence.recall('_habitat', { fresh: true });"), false,
            '"persistence" is the store, recall is a read');
        assert.strictEqual(writesIn("const state = await this.persistence.recall('_flywheel', {});"), false);
    });

    await test('W3: a cache set is not a durable write', () => {
        assert.strictEqual(writesIn("getMemoize().set('memory:' + key, content, { ttl });"), false,
            'an in-memory cache write leaves nothing to recover');
    });

    await test('W4: a comment that mentions save() is not a write', () => {
        assert.strictEqual(writesIn("// workspace: null - see save(); flat row\nreturn state;"), false,
            'prose is not code; the census grades the statement the try body runs');
    });

    // ==================== behavioural pins ====================

    const auditMod = require(path.join(ROOT, 'lib', 'audit'));
    const brainMod = require(path.join(ROOT, 'lib', 'brain'));
    const memory = require(path.join(ROOT, 'lib', 'memory'));
    const origLog = auditMod.log;
    const origWrite = brainMod.write;
    const captured = [];
    // (audit lane) log() now refuses a non-string action, so the contract is
    // log(name, data): the stub records the row shape the ledger really stores.
    auditMod.log = (name, data) => { captured.push({ type: name, ...(data || {}) }); };

    try {
        brainMod.write = async () => { throw new Error('disk full (catch-census pin)'); };
        await test('M1: a failed state() write reports persisted:false and audits the receipt', async () => {
            const out = await memory.state('catch-census-k', { x: 1 });
            assert.strictEqual(out.success, true, 'the cache still answers');
            assert.strictEqual(out.persisted, false, 'the caller must not see a clean success');
            assert.ok(captured.some((r) => r && r.type === 'memory_state_persist_failed'),
                'audit must carry memory_state_persist_failed; saw ' + JSON.stringify(captured.map((r) => r && r.type)));
        });

        await test('M2: a failed forget() write reports persisted:false (the tombstone is the receipt)', async () => {
            captured.length = 0;
            const out = await memory.forget('catch-census-k');
            assert.strictEqual(out.success, true);
            assert.strictEqual(out.deleted, true);
            assert.strictEqual(out.persisted, false, 'a delete that did not land must not read as durable');
            assert.ok(captured.some((r) => r && r.type === 'memory_forget_persist_failed'),
                'audit must carry memory_forget_persist_failed; saw ' + JSON.stringify(captured.map((r) => r && r.type)));
        });

        await test('M3: control — a successful write keeps the exact old shape', async () => {
            brainMod.write = origWrite;
            const out = await memory.state('catch-census-ok', { x: 2 });
            assert.strictEqual(out.success, true);
            assert.strictEqual(Object.prototype.hasOwnProperty.call(out, 'persisted'), false,
                'the happy path must not grow a persisted field');
        });
    } finally {
        auditMod.log = origLog;
        brainMod.write = origWrite;
    }

    console.log(`\n  high-risk: ${highRisk.map((r) => r.file + ':' + r.line).join(', ')}`);
    console.log(`\n  census: ${rows.length} swallows, ${highRisk.length} high-risk (awaited write), ` +
        `${rows.filter((r) => !r.commented && !r.probe && !r.parse).length} undocumented`);

    // `--report` writes the evidence file tomorrow's durability fix reads. It is
    // opt-in on purpose: a suite that rewrites a tracked page on every run makes
    // the tree dirty and the wall dishonest (the docs-build lesson).
    if (process.argv.includes('--report')) {
        const file = path.join(ROOT, 'labs', 'reports', 'swallow-census-2026-12-31.md');
        fs.writeFileSync(file, report(rows, highRisk), 'utf8');
        console.log(`\n  report: ${path.relative(ROOT, file)}`);
    }

    console.log(`\n  ${results.passed} passed, ${results.failed} failed`);
    process.exit(results.failed ? 1 : 0);
})();
