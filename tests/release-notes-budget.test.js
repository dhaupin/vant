#!/usr/bin/env node
/**
 * Release-notes BODY BUDGET (the 0.8.6 checkpoint blocker).
 *
 * GitHub refuses a release body over 125,000 characters - `gh release create
 * --notes-file` answers 422 "body is too long" - and the accumulated 0.8.6
 * notes are ~372 KB, so the release step could never cut an object. The
 * generator now emits a bounded summary by default (the shape the workflow
 * already consumes), while keeping the full detail behind --full/--full-out.
 *
 *   B1  the body the workflow would post is under GitHub's wall
 *   B2  every pass section heading survives (nothing silently disappears)
 *   B3  what was left out is STATED in place, and the totals are named
 *   B4  the full extraction is preserved (--full == --full-out) and larger
 *   B5  an empty extraction still refuses (exit 1, named reason, no body)
 *   B6  the output is deterministic (same tree -> same bytes)
 *
 * Run: node tests/release-notes-budget.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const { runBin } = require('./_child');

const SCRIPT = path.join(ROOT, 'scripts', 'release-notes.js');
const CHANGELOG = path.join(ROOT, 'CHANGELOG.md');
// GitHub's own wall, not our internal cap: this is the property that matters.
const GITHUB_BODY_LIMIT = 125000;

let passed = 0;
let failed = 0;
async function test(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  ✓ ' + name);
    } catch (e) {
        failed++;
        console.log('  ✗ ' + name + ': ' + e.message);
    }
}

/** The section headings the generator extracts: every "## [Unreleased]" from
 *  the top of the changelog down to the first other "## " heading. */
function sourceHeadings() {
    const lines = fs.readFileSync(CHANGELOG, 'utf8').split('\n');
    let i = 0;
    while (i < lines.length && !/^#{1,2} /.test(lines[i])) i++;
    const headings = [];
    for (; i < lines.length; i++) {
        if (!/^## /.test(lines[i])) continue;
        if (!/^## \[Unreleased\]/.test(lines[i])) break;
        headings.push(lines[i].trim());
    }
    return headings;
}

(async () => {
    console.log('release-notes-budget');

    const body = await runBin(SCRIPT, ['0.8.6'], { timeoutMs: 60000 });
    const bodyChars = [...body].length;
    const headings = sourceHeadings();

    await test('B1: the body the workflow posts is under GitHub\'s 125,000-character wall', async () => {
        assert(headings.length > 100, 'control: this tree must still have many pass sections');
        assert(bodyChars < GITHUB_BODY_LIMIT,
            `body is ${bodyChars} chars, over GitHub's ${GITHUB_BODY_LIMIT} limit`);
    });

    await test('B2: every pass-section heading survives into the body', async () => {
        assert.strictEqual((body.match(/^## \[Unreleased\]/gm) || []).length, headings.length,
            'heading count changed: ' + headings.length + ' in CHANGELOG, ' +
            (body.match(/^## \[Unreleased\]/gm) || []).length + ' in the body');
        const missing = headings.filter((h) => !body.includes(h));
        assert.strictEqual(missing.length, 0, 'headings dropped: ' + missing.slice(0, 3).join(' | '));
    });

    await test('B3: what was left out is stated in place, and the totals are named', async () => {
        assert(/^_Bounded summary of \d+ pass sections/m.test(body),
            'the body must name what it is a summary of');
        const sections = headings.length;
        assert(body.includes(String(sections)), 'the summary must name the section count');
        // A per-section marker for anything not shown in full.
        const markers = body.match(/_… /g) || [];
        assert(markers.length > 0, 'sections are summarised, so the omission marker must appear');
    });

    await test('B4: the full extraction is preserved and larger than the body', async () => {
        const full = await runBin(SCRIPT, ['0.8.6', '--full'], { timeoutMs: 60000 });
        const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vant-relnotes-')), 'full.md');
        await runBin(SCRIPT, ['0.8.6', '--full-out=' + tmp], { timeoutMs: 60000 });
        assert.strictEqual(fs.readFileSync(tmp, 'utf8'), full,
            '--full-out must write exactly what --full prints');
        assert(fs.statSync(tmp).size > Buffer.byteLength(body, 'utf8'),
            'the full notes must carry more than the bounded body');
        fs.rmSync(path.dirname(tmp), { recursive: true, force: true });
    });

    await test('B5: an empty extraction still refuses (exit 1, named reason, no body)', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-relnotes-empty-'));
        const empty = path.join(dir, 'CHANGELOG.md');
        fs.writeFileSync(empty, '# Changelog\n\n## [0.8.6] - 2026-01-01\n\n- nothing pending here\n');
        let err = null;
        try {
            await runBin(SCRIPT, ['0.8.6', '--changelog=' + empty], { timeoutMs: 30000 });
        } catch (e) {
            err = e;
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
        assert(err, 'an empty extraction must exit non-zero');
        assert.strictEqual(err.code, 1, 'expected exit 1, got ' + err.code);
        assert(/nothing to extract|refusing/.test(String(err.stderr || '')),
            'the refusal must name its reason: ' + String(err.stderr || '').slice(0, 120));
        assert(!String(err.stdout || '').trim(), 'a refusal must not print a body');
    });

    await test('B6: the output is deterministic for the same tree', async () => {
        const again = await runBin(SCRIPT, ['0.8.6'], { timeoutMs: 60000 });
        assert.strictEqual(again, body, 'two runs of the same tree must be byte-identical');
    });

    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed === 0 ? 0 : 1);
})();
