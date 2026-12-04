#!/usr/bin/env node
/**
 * Round 24 - the collector that decoded every pipe chunk on its own.
 *
 * `tests/_child.js spawnCollect` accumulated child output with
 * `stdout += chunk`. A Buffer added to a string calls `toString()` on THAT
 * chunk, so a multi-byte character straddling a pipe read (the pipe hands over
 * 64KiB at a time) is decoded twice, as two U+FFFD. The capture is then longer
 * than the bytes the child wrote, and any byte-equality pin silently depends on
 * where the output happens to end.
 *
 * Observed live: `tests/release-notes-budget.test.js` B4 compares `--full`'s
 * captured stdout with `--full-out`'s file. It passed on `axolotl` by alignment
 * luck; once CHANGELOG.md grew ~2k chars a `→` landed on the 64KiB boundary and
 * the pin failed with "captured 378225 / file 378224".
 *
 * Pins:
 *   1. a character split across three writes arrives as ONE character;
 *   2. a character straddling the 64KiB pipe read is intact (the B4 shape);
 *   3. stderr is collected the same way;
 *   4. control - plain ASCII is unchanged.
 *
 * Run: node tests/child-harness-decode.test.js
 */

'use strict';

const assert = require('assert');
const { spawnCollect } = require('./_child');

const results = { passed: 0, failed: 0 };

async function test(name, fn) {
    try {
        await fn();
        results.passed++;
        console.log(`  ✓ ${name}`);
    } catch (e) {
        results.failed++;
        console.log(`  ✗ ${name}: ${e.message.split('\n')[0]}`);
    }
}

const ARROW = '→';                      // U+2192, three bytes in UTF-8
const run = (script) => spawnCollect(process.execPath, ['-e', script], { label: 'decode-pin', timeoutMs: 30000 });

(async () => {
    await test('a character split across three writes arrives as one character', async () => {
        const script = `
            const b = Buffer.from(${JSON.stringify(ARROW)});
            process.stdout.write(b.subarray(0, 1));
            setTimeout(() => {
                process.stdout.write(b.subarray(1, 2));
                setTimeout(() => process.stdout.write(b.subarray(2)), 30);
            }, 30);
        `;
        const out = (await run(script)).stdout;
        assert.strictEqual(out, ARROW,
            `expected one character, got ${out.length} char(s): ${JSON.stringify(out)}`);
    });

    await test('a character straddling the 64KiB pipe read is intact', async () => {
        // The pipe cannot hand over more than 64KiB per read, so a payload of
        // 65535 'a' plus a three-byte character is guaranteed to split mid-char.
        // ONE write larger than the pipe capacity: the reader takes 64KiB and
        // then the remainder, so the character cannot arrive whole.
        const script = `
            process.stdout.write(Buffer.concat([
                Buffer.from('a'.repeat(65535)),
                Buffer.from(${JSON.stringify(ARROW)}),
            ]));
        `;
        const out = (await run(script)).stdout;
        assert.strictEqual(out.length, 65536,
            `captured ${out.length} char(s) for 65536 characters of output`);
        assert.ok(out.endsWith(ARROW), `tail is ${JSON.stringify(out.slice(-4))}`);
    });

    await test('stderr is collected the same way', async () => {
        const script = `
            const b = Buffer.from(${JSON.stringify(ARROW)});
            process.stderr.write(b.subarray(0, 1));
            setTimeout(() => process.stderr.write(b.subarray(1)), 30);
        `;
        const r = await run(script);
        assert.strictEqual(r.stderr, ARROW,
            `expected one character, got ${r.stderr.length} char(s): ${JSON.stringify(r.stderr)}`);
    });

    await test('control: plain ASCII output is unchanged', async () => {
        const r = await run("process.stdout.write('plain ascii\\n')");
        assert.strictEqual(r.stdout, 'plain ascii\n');
    });

    console.log('\n--- RESULTS ---');
    console.log(`  Passed:  ${results.passed}`);
    console.log(`  Failed:  ${results.failed}`);
    console.log(`  Total:   ${results.passed + results.failed}\n`);
    process.exit(results.failed > 0 ? 1 : 0);
})();
