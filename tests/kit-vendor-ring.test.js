#!/usr/bin/env node
/**
 * The kit vendoring ring (Round 186g).
 *
 * `web/kit` is the SINGLE source for the two contract files and the two
 * renderers; every renderer frame holds a byte-identical copy beside a
 * `.sha256` pin. The ring had no direct suite: a locally edited vendored copy
 * surfaced only through the crashtest harness, where it read as a request-shape
 * flood breaking fifteen probes. This suite answers the question directly and
 * names the file.
 */
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

let pass = 0;
let fail = 0;
function t(name, fn) {
    try { fn(); console.log('  ✓ ' + name); pass++; }
    catch (e) { console.log('  ✗ ' + name + ' — ' + e.message); fail++; }
}

// Every pinned vendored file -> the kit source it must equal.
const PAIRS = [
    ['web/dashboard/functions/lib/relay-contract.cjs', 'web/kit/contracts/relay-contract.js'],
    ['web/dashboard/functions/lib/relay-contract.d.cts', 'web/kit/contracts/relay-contract.d.ts'],
    ['web/relay/functions/lib/relay-contract.cjs', 'web/kit/contracts/relay-contract.js'],
    ['web/relay/functions/lib/relay-contract.d.cts', 'web/kit/contracts/relay-contract.d.ts'],
    ['web/dashboard/functions/lib/traveler-contract.cjs', 'web/kit/contracts/traveler-contract.js'],
    ['web/dashboard/functions/lib/traveler-contract.d.cts', 'web/kit/contracts/traveler-contract.d.ts'],
    ['web/relay/functions/lib/traveler-contract.cjs', 'web/kit/contracts/traveler-contract.js'],
    ['web/relay/functions/lib/traveler-contract.d.cts', 'web/kit/contracts/traveler-contract.d.ts'],
    ['web/dashboard/functions/lib/adapter-contract.cjs', 'web/kit/contracts/adapter-contract.js'],
    ['web/dashboard/functions/lib/adapter-contract.d.cts', 'web/kit/contracts/adapter-contract.d.ts'],
    ['web/dashboard/src/frame/CarrierShare.tsx', 'web/kit/components/carrier-share.tsx'],
    ['web/dashboard/src/frame/StructAudit.tsx', 'web/kit/components/struct-audit.tsx']
];

t('K1 the script agrees the ring is clean', () => {
    const out = execFileSync(process.execPath, ['scripts/vendor-relay-kit.js', '--check'],
        { cwd: ROOT, encoding: 'utf8', timeout: 120000 });
    const drift = out.split('\n').filter((l) => l.startsWith('[drift]'));
    assert.deepStrictEqual(drift, [], 'drift: ' + drift.join(' | '));
    const oks = out.split('\n').filter((l) => l.startsWith('[ok]')).length;
    assert.strictEqual(oks, PAIRS.length, 'expected one [ok] per pin, got ' + oks);
});

t('K2 every vendored copy is byte-identical to its kit head', () => {
    for (const [vendored, source] of PAIRS) {
        const a = fs.readFileSync(path.join(ROOT, vendored));
        const b = fs.readFileSync(path.join(ROOT, source));
        assert.ok(a.equals(b), vendored + ' differs from ' + source + ' — run: node scripts/vendor-relay-kit.js');
    }
});

t('K3 every pin sidecar names its own vendored bytes', () => {
    for (const [vendored] of PAIRS) {
        const pinFile = path.join(ROOT, vendored + '.sha256');
        assert.ok(fs.existsSync(pinFile), 'missing pin: ' + vendored + '.sha256');
        const [digest, named] = fs.readFileSync(pinFile, 'utf8').trim().split(/\s+/);
        assert.strictEqual(named, vendored, 'pin sidecar for ' + vendored + ' names ' + named);
        assert.strictEqual(digest, sha(fs.readFileSync(path.join(ROOT, vendored))),
            'stale pin: ' + vendored + '.sha256 — run: node scripts/vendor-relay-kit.js');
    }
});

t('K4 the pin discriminates (one mutated byte breaks it)', () => {
    const buf = fs.readFileSync(path.join(ROOT, 'web/kit/components/struct-audit.tsx'));
    const mutated = Buffer.from(buf);
    mutated[mutated.length - 1] = mutated[mutated.length - 1] ^ 0x01;
    assert.notStrictEqual(sha(buf), sha(mutated));
});

t('K5 the vendored components stand alone (no frame-local import)', () => {
    for (const rel of ['web/dashboard/src/frame/StructAudit.tsx', 'web/dashboard/src/frame/CarrierShare.tsx']) {
        const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
        const imports = [...src.matchAll(/^import .* from "([^"]+)"/gm)].map((m) => m[1]);
        const local = imports.filter((i) => i.startsWith('.'));
        assert.deepStrictEqual(local, [],
            rel + ' imports ' + local.join(', ') + ' — a vendored copy cannot reach frame-local helpers; put the helper in the kit head');
    }
});

t('K6 the feed href is guarded where it is rendered', () => {
    const src = fs.readFileSync(path.join(ROOT, 'web/kit/components/struct-audit.tsx'), 'utf8');
    assert.ok(/function safeExternalUrl\(/.test(src), 'the kit head must carry the href guard itself');
    const anchor = src.slice(src.indexOf('href={'));
    assert.ok(anchor.startsWith('href={safeExternalUrl('), 'sourceHref must reach href only through the guard');
});

console.log('=== kit vendor ring: ' + pass + ' passed, ' + fail + ' failed ===');
process.exit(fail ? 1 : 0);
