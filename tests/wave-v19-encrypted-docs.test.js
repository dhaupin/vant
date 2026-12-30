#!/usr/bin/env node
/**
 * Wave v19 docs pin (T1234-VANT-HH8CY): encrypted-brain documentation truth.
 *
 * The docs must not tell a reader to edit brain/core root files directly.
 * Reading goes through `vant onboard read <file>`; category documents are
 * written through `vant memory learn` / `memory.learn`; core root files are
 * written through `brain.writeTo` from code. The wording must stay accurate
 * for both sealed-at-rest and plaintext/unencrypted brains.
 *
 * Pins:
 *   D1  no doc/README gives the old raw-edit guidance
 *   D2  onboarding, brain, manual-brain and custom-island name the supported
 *       read and write paths and distinguish sealed from unencrypted brains
 *   D3  the multi-agent example uses brain.writeTo, not fs.appendFileSync
 *   D4  manual-brain keeps its plain-text-only scope explicit
 *   D5  custom-island creates content through the API, not a raw file write
 *   D6  succession and troubleshooting point at commands, not hand edits
 *   D7  the documented code anchors exist in the source
 *
 * Run: node tests/wave-v19-encrypted-docs.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

let passed = 0, failed = 0;
const failures = [];

function check(name, fn) {
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        const msg = name + ': ' + ((e && e.message) || e);
        failures.push(msg);
        console.log('  \u2717 ' + msg.split('\n')[0]);
    }
}

function read(rel) {
    return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

function markdownFiles() {
    const out = [];
    const walk = (dir) => {
        for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, ent.name);
            if (ent.isDirectory()) walk(full);
            else if (ent.isFile() && ent.name.endsWith('.md')) out.push(full);
        }
    };
    walk(path.join(ROOT, 'docs'));
    out.push(path.join(ROOT, 'README.md'));
    return out;
}

function rel(file) {
    return path.relative(ROOT, file).split(path.sep).join('/');
}

console.log('\n\ud83d\udd12  WAVE V19 ENCRYPTED-BRAIN DOCS (T1234-VANT-HH8CY)\n');

check('D1 no doc gives raw direct-edit guidance for brain/core files', () => {
    const bad = [];
    const forbidden = [
        /\bedit it directly\b/i,
        /\bedit them directly\b/i,
        /\bwrite the file there\b/i,
        /fs\.appendFileSync\(lessonsPath/i,
        /\bmerge or rebase the brain files by hand\b/i,
        /\bediting the public template by hand\b/i
    ];
    for (const file of markdownFiles()) {
        const lines = fs.readFileSync(file, 'utf8').split('\n');
        lines.forEach((line, i) => {
            for (const re of forbidden) {
                if (re.test(line)) bad.push(rel(file) + ':' + (i + 1) + ' ' + line.trim().slice(0, 120));
            }
        });
    }
    assert.deepStrictEqual(bad, [], 'raw-edit guidance remains:\n' + bad.join('\n'));
});

check('D2 the core docs name read/write paths and cover sealed and unencrypted brains', () => {
    for (const file of [
        'docs/getting-started/agent-onboarding.md',
        'docs/memory/brain.md',
        'docs/essential/manual-brain.md',
        'docs/essential/custom-island.md'
    ]) {
        const text = read(file);
        assert.match(text, /vant onboard read/, file + ' missing vant onboard read');
        assert.match(text, /brain\.writeTo/, file + ' missing brain.writeTo');
        assert.match(text, /sealed|encrypt/i, file + ' missing sealed/encrypted wording');
        assert.match(text, /unencrypted/i, file + ' missing unencrypted wording');
    }
});

check('D3 multi-agent example writes lessons through the brain API, not fs', () => {
    const text = read('docs/multi-agent/agents.md');
    assert.match(text, /brain\.writeTo/);
    assert.ok(!/fs\.appendFileSync\(lessonsPath/.test(text), 'raw fs append remains in example');
    assert.match(text, /vant onboard read lessons\.md/);
    assert.match(text, /memory\.learn/);
    assert.match(text, /ciphertext|sealed/i);
});

check('D4 manual-brain keeps its plain-text-only scope explicit', () => {
    const text = read('docs/essential/manual-brain.md');
    assert.match(text, /plain-text, unencrypted brain/i);
    assert.match(text, /Plain-Text Only/);
    assert.match(text, /vant memory learn|memory\.learn/);
    assert.match(text, /vant onboard read/);
    assert.match(text, /brain\.writeTo/);
});

check('D5 custom-island creates content through the API, not a raw file write', () => {
    const text = read('docs/essential/custom-island.md');
    assert.ok(!/Write the file there/.test(text), 'raw file-write instruction remains');
    assert.match(text, /islands\.createIsland/);
    assert.match(text, /brain\.writeTo/);
    assert.match(text, /vant onboard read herbalism\.md/);
});

check('D6 succession and troubleshooting point at commands, not hand edits', () => {
    const succession = read('docs/multi-agent/succession.md');
    assert.match(succession, /vant succession trust/);
    assert.ok(!/Editing the public template by hand/.test(succession));
    const trouble = read('docs/advanced/troubleshooting.md');
    assert.match(trouble, /vant onboard read/);
    assert.match(trouble, /memory\.learn|brain\.writeTo/);
    assert.ok(!/Merge or rebase the brain files by hand/.test(trouble));
});

check('D7 the documented code anchors exist in the source', () => {
    const brainSrc = read('lib/brain.js');
    const memorySrc = read('lib/memory.js');
    const onboardSrc = read('lib/onboard.js');
    const onboardBin = read('bin/onboard.js');
    assert.match(brainSrc, /async function writeTo\(/);
    assert.match(brainSrc, /format\.saveFile\(path\.join\(root, brain\.name, keyWithExt\)/);
    assert.match(memorySrc, /async learn\(key, content, opts = \{\}\)/);
    assert.match(onboardSrc, /const item = await _loadOnboardItem\(filename\);\n\s*if \(!item\) return null;\n\s*const info = _fileInfoFromItem\(filename, item\);/);
    assert.match(onboardBin, /cmd === 'read'/);
});

console.log('\n=== wave v19 encrypted-brain docs: ' + passed + ' passed, ' + failed + ' failed ===\n');
if (failed) {
    console.log('Failures:');
    for (const f of failures) console.log('  - ' + f);
}
process.exit(failed ? 1 : 0);
