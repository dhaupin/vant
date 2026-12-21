#!/usr/bin/env node
/**
 * scripts/scan-deadlines.js pins (vant#621).
 *
 * The class: an outbound call with no deadline holds a promise chain forever.
 * One peer that accepts a socket and never answers is enough, because every
 * outer budget becomes a lie while the call cannot settle.
 *
 *   1. the issue's shape: a bare `fetch(url)` is a finding
 *   2. a deadline INSIDE a multi-line option object is seen (the scan reads the
 *      whole argument list, not one line)
 *   3. `network.fetch` inherits the wrapper deadline and is not a finding
 *   4. a method DEFINITION (`async fetch(opts) {`) is not a call site
 *   5. a COMMENT that mentions `fetch()` is not a call site
 *   6. child-process verbs count only when the file imports them
 *   7. the CLI fails a fixture tree and passes this one
 *   8. every decision row still matches a live site (no stale blessing), and
 *      the four real GAPS are pinned by name
 *   9. a black-hole server proves the class: with a deadline the call fails in
 *      time, without one it does not settle
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SCANNER = path.join(ROOT, 'scripts', 'scan-deadlines.js');
const { scan, scanText, staleAllowEntries, ALLOW } = require(SCANNER);

let passed = 0, failed = 0;
function test(name, fn) {
    try { fn(); passed++; console.log('  \u2713 ' + name); }
    catch (e) { failed++; console.log('  \u2717 ' + name + ': ' + String(e.message || e).split('\n')[0]); }
}
async function testAsync(name, fn) {
    try { await fn(); passed++; console.log('  \u2713 ' + name); }
    catch (e) { failed++; console.log('  \u2717 ' + name + ': ' + String(e.message || e).split('\n')[0]); }
}

function tree(files) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scan-deadline-'));
    for (const [rel, text] of Object.entries(files)) {
        const abs = path.join(dir, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, text);
    }
    return dir;
}
const cli = (dir) => spawnSync(process.execPath, [SCANNER, '--json', '--target', dir, '--dir', '.'], { encoding: 'utf8', timeout: 30000 });
const rm = (dir) => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_e) { /* leave */ } };

console.log('\n=== deadline scan pins ===\n');

(async () => {
    test('D1 a bare fetch with no signal and no timeout is a finding', () => {
        const sites = scanText("async function f(u) { const r = await fetch(u); return r; }\n");
        assert.strictEqual(sites.length, 1, 'sites: ' + sites.length);
        assert.strictEqual(sites[0].bounded, false);
        assert.strictEqual(sites[0].policy, false);
        assert.strictEqual(sites[0].line, 1);
    });

    test('D2 a deadline inside a multi-line option object counts', () => {
        const src = [
            'const res = await fetch(url, {',
            "    method: 'POST',",
            '    headers: { a: 1 },',
            '    signal: AbortSignal.timeout(2500)',
            '});',
            ''
        ].join('\n');
        const sites = scanText(src);
        assert.strictEqual(sites.length, 1, 'sites: ' + sites.length);
        assert.strictEqual(sites[0].bounded, true, 'a signal four lines down was not read');
    });

    test('D3 the module wrapper inherits the deadline (policy, not a finding)', () => {
        const sites = scanText("await network.fetch(url, { method: 'GET' });\n");
        assert.strictEqual(sites.length, 1);
        assert.strictEqual(sites[0].policy, true, 'network.fetch was graded as a bare global');
        assert.strictEqual(sites[0].bounded, false);
    });

    test('D4 a method definition is not a call site', () => {
        const src = [
            'class C {',
            '    async fetch({ refresh = false } = {}) {',
            '        return 1;',
            '    }',
            '}',
            ''
        ].join('\n');
        assert.strictEqual(scanText(src).length, 0, 'a definition counted as a call');
    });

    test('D5 a comment that mentions fetch() is prose, not a call', () => {
        const src = [
            '// fetch() to an external API is denied by default',
            '/* execSync(`git commit`) is the old shape */',
            "const u = 'https://example.test/x';",
            ''
        ].join('\n');
        assert.strictEqual(scanText(src).length, 0, 'a comment counted as a call');
    });

    test('D6 child-process verbs count only when imported, and a timeout bounds them', () => {
        const withImport = [
            "const { execFileSync } = require('child_process');",
            "execFileSync('git', ['log'], { encoding: 'utf8' });",
            "execFileSync('git', ['log'], { timeout: 5000 });",
            ''
        ].join('\n');
        const sites = scanText(withImport);
        assert.strictEqual(sites.length, 2, 'sites: ' + sites.length);
        assert.strictEqual(sites[0].bounded, false, 'the unbounded verb passed');
        assert.strictEqual(sites[1].bounded, true, 'the bounded verb failed');
        // No import: `spawn` here is an in-process agent factory, not a process.
        const noImport = 'agents.spawn({ name: "x" });\n';
        assert.strictEqual(scanText(noImport).length, 0, 'a non-imported verb was scanned');
    });

    test('D7 the CLI fails a fixture with an unreviewed call, and --json names it', () => {
        const dir = tree({ 'lib/a.js': 'async function f(u) { return await fetch(u); }\n' });
        try {
            const r = cli(dir);
            assert.strictEqual(r.status, 1, 'exit ' + r.status + ' stdout=' + String(r.stdout).slice(0, 200));
            const out = JSON.parse(String(r.stdout));
            assert.strictEqual(out.findings.length, 1, 'findings: ' + out.findings.length);
            assert.strictEqual(out.findings[0].file, 'lib/a.js');
        } finally { rm(dir); }
    });

    test('D8 this tree has no unreviewed call, no gap, and no stale row', () => {
        const { findings, reviewed } = scan(ROOT, ['lib']);
        assert.strictEqual(findings.length, 0, 'unreviewed: ' + findings.map((f) => f.file + ':' + f.line).join(', '));
        // (round 185) The gaps are pinned by IDENTITY (file + call), not by
        // line: a line pin failed every time an unrelated edit above the call
        // moved it, while the thing worth pinning - which four calls carry no
        // deadline - never changed. A new gap, a removed gap or a changed call
        // still fails; only the address stopped being the assertion.
        const gaps = reviewed.filter((r) => r.decision === 'gap')
            .map((r) => r.file + ' :: ' + r.expr.trim()).sort();
        // (vant#814) Three of the four gaps closed: the remote brain read rides
        // lib/network.fetchJson (deadline + wall) and the embedder POSTs carry
        // AbortSignal.timeout. (vant#816) The last one closed too: the git CLI
        // fallback carries `timeout: 15000`. The healthy state is an EMPTY list,
        // so the assertion is "no gap", not "these four".
        assert.deepStrictEqual(gaps, [], 'the gap list moved: ' + gaps.join(' | '));
        const stale = staleAllowEntries(reviewed);
        assert.strictEqual(stale.length, 0, 'stale rows: ' + stale.map((s) => s.file + ' ' + s.call).join(', '));
        // The census is the point: most sites do carry a deadline.
        assert.ok(reviewed.length >= 30, 'reviewed sites: ' + reviewed.length);
    });

    test('D9 a decision row that matches nothing is stale, never silent', () => {
        const fake = ALLOW.map((a) => ({ ...a, file: a.file, expr: a.call }));
        const missingOne = staleAllowEntries(fake.slice(1));
        assert.strictEqual(missingOne.length, 1, 'stale rows: ' + missingOne.length);
        assert.strictEqual(missingOne[0].file, ALLOW[0].file);
    });

    // ---- the class itself: a server that accepts and never answers -----------
    await testAsync('D10 a black-hole peer: the deadline settles the call, its absence does not', async () => {
        const sockets = new Set();
        const server = net.createServer((sock) => { sockets.add(sock); sock.on('error', () => {}); /* never reply */ });
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        const port = server.address().port;
        const url = 'http://127.0.0.1:' + port + '/hang';
        try {
            const t0 = Date.now();
            let abortError = null;
            try {
                await fetch(url, { signal: AbortSignal.timeout(300) });
            } catch (e) { abortError = e; }
            const elapsed = Date.now() - t0;
            assert.ok(abortError, 'the bounded call resolved against a server that never answers');
            assert.match(String(abortError.name || ''), /Abort|Timeout/i, 'wrong error: ' + abortError.name);
            assert.ok(elapsed < 3000, 'the bounded call took ' + elapsed + 'ms, past a generous ceiling');

            // The same call with no deadline does NOT settle: that is the bug the
            // scan finds. Race it, then let the socket go.
            const unbounded = await Promise.race([
                fetch(url).then(() => 'resolved', () => 'rejected'),
                new Promise((resolve) => setTimeout(() => resolve('still-waiting'), 700)),
            ]);
            assert.strictEqual(unbounded, 'still-waiting',
                'a black-hole peer settled an unbounded fetch (the class is not reproducible here)');
        } finally {
            for (const s of sockets) { try { s.destroy(); } catch (_e) { /* gone */ } }
            await new Promise((resolve) => server.close(resolve));
        }
    });

    console.log('\n=== deadline scan pins: ' + passed + ' passed, ' + failed + ' failed ===');
    process.exit(failed === 0 ? 0 : 1);
})().catch((e) => {
    console.error('deadline pins crashed: ' + (e && e.message));
    process.exit(1);
});
