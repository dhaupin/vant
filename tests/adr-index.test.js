#!/usr/bin/env node
/**
 * ADR index pins (vant#661)
 *
 * THE CONTRACT: docs/adr/ holds the security decisions this tree already made.
 * Every record states its status, context, decision, consequences, the
 * alternatives it rejected, and the evidence. A record is only worth reading if
 * its evidence is real, so this suite resolves every path a record cites. A
 * decision that points at a renamed or deleted file is a defect in the record.
 *
 * DISCRIMINATION, stated honestly: before this change docs/adr/ did not exist,
 * so every pin below fails pre-fix with ENOENT on the directory. That is a
 * missing contract, not a behavioural flip. The behavioural half is A4: delete
 * one cited file and its record fails while the rest stay green, and A7 fails
 * when a record has no index row. A8 and A9 grade the template and the
 * pull-request ask: remove either and the pin for it fails alone (measured: the
 * template takes A1 and A8 down, the PR template takes A9 down, nothing else).
 *
 * Run: node tests/adr-index.test.js
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const ADR_DIR = path.join(ROOT, 'docs', 'adr');

const results = { passed: 0, failed: 0, tests: [] };
function test(name, fn) {
    try {
        const result = fn();
        if (result === true || (result && result.success)) {
            results.passed++;
            results.tests.push({ name, ok: true });
            console.log(`  \u2713 ${name}`);
        } else {
            results.failed++;
            results.tests.push({ name, ok: false, error: result && result.error });
            console.log(`  \u2717 ${name}: ${(result && result.error) || 'assertion failed'}`);
        }
    } catch (e) {
        results.failed++;
        results.tests.push({ name, ok: false, error: e.message });
        console.log(`  \u2717 ${name}: ${e.message}`);
    }
}

function records() {
    return fs.readdirSync(ADR_DIR)
        .filter((f) => /^\d{4}-[a-z0-9-]+\.md$/.test(f))
        .sort();
}

function read(rel) {
    return fs.readFileSync(path.join(ADR_DIR, rel), 'utf8');
}

const REQUIRED_SECTIONS = ['## Status', '## Context', '## Decision', '## Consequences', '## Alternatives rejected', '## Evidence'];
const REQUIRED_FIELDS = ['version', 'permalink', 'layout', 'title', 'description', 'nav_order'];

test('A1 docs/adr holds the index, the template and eleven decision records', () => {
    if (!fs.existsSync(ADR_DIR)) return { success: false, error: 'docs/adr does not exist' };
    if (!fs.existsSync(path.join(ADR_DIR, 'README.md'))) return { success: false, error: 'docs/adr/README.md is missing' };
    const list = records();
    if (list.length !== 11) return { success: false, error: `expected 11 records, found ${list.length}: ${list.join(', ')}` };
    if (!fs.existsSync(path.join(ADR_DIR, 'TEMPLATE.md'))) return { success: false, error: 'docs/adr/TEMPLATE.md is missing' };
    return { success: true };
});

test('A2 every record carries a unique four-digit number that matches its file name', () => {
    const list = records();
    const numbers = [];
    for (const rel of list) {
        const m = rel.match(/^(\d{4})-/);
        if (!m) return { success: false, error: `${rel} has no four-digit prefix` };
        numbers.push(m[1]);
        const heading = read(rel).match(/^# ADR (\d{4}):/m);
        if (!heading) return { success: false, error: `${rel} has no "# ADR NNNN:" heading` };
        if (heading[1] !== m[1]) return { success: false, error: `${rel} heading says ADR ${heading[1]}` };
    }
    const dupes = numbers.filter((n, i) => numbers.indexOf(n) !== i);
    if (dupes.length) return { success: false, error: 'duplicate numbers: ' + dupes.join(', ') };
    return { success: true };
});

test('A3 every record states status, context, decision, consequences, alternatives and evidence', () => {
    for (const rel of records()) {
        const text = read(rel);
        for (const section of REQUIRED_SECTIONS) {
            if (!text.includes('\n' + section + '\n')) {
                return { success: false, error: `${rel} is missing the "${section}" section` };
            }
        }
    }
    return { success: true };
});

test('A4 every Evidence path a record cites exists on disk', () => {
    const missing = [];
    for (const rel of records()) {
        const text = read(rel);
        const section = text.split('\n## Evidence\n')[1];
        if (!section) { missing.push(`${rel}: no evidence section`); continue; }
        const bullets = section.split('\n').filter((l) => l.startsWith('- '));
        if (bullets.length === 0) { missing.push(`${rel}: evidence section has no bullets`); continue; }
        for (const bullet of bullets) {
            const m = bullet.match(/^- `([^`]+)`/);
            if (!m) { missing.push(`${rel}: a bullet does not start with a backticked path`); continue; }
            const cited = m[1].replace(/[#:].*$/, '').trim();
            if (!fs.existsSync(path.join(ROOT, cited))) missing.push(`${rel}: cites ${cited}, which is not on disk`);
        }
    }
    return missing.length ? { success: false, error: missing.join('; ') } : { success: true };
});

test('A5 no record uses an em dash or an en dash', () => {
    const bad = [];
    for (const rel of ['README.md', ...records()]) {
        const text = read(rel);
        const lines = text.split('\n');
        lines.forEach((line, i) => {
            if (/[\u2013\u2014]/.test(line)) bad.push(`${rel}:${i + 1}`);
        });
    }
    return bad.length ? { success: false, error: 'dashes at ' + bad.join(', ') } : { success: true };
});

test('A6 every page carries the five style fields, a description, and an /adr permalink', () => {
    const seen = new Set();
    for (const rel of ['README.md', ...records()]) {
        const text = read(rel);
        const fm = text.match(/^---\n([\s\S]*?)\n---/);
        if (!fm) return { success: false, error: `${rel} has no frontmatter block` };
        for (const field of REQUIRED_FIELDS) {
            if (!new RegExp('^' + field + ':\\s*\\S', 'm').test(fm[1])) {
                return { success: false, error: `${rel} is missing frontmatter "${field}"` };
            }
        }
        const permalink = (fm[1].match(/^permalink:\s*(\S+)/m) || [])[1];
        if (!permalink || !permalink.startsWith('/adr')) {
            return { success: false, error: `${rel} permalink "${permalink}" does not start with /adr` };
        }
        if (seen.has(permalink)) return { success: false, error: `duplicate permalink ${permalink}` };
        seen.add(permalink);
    }
    return { success: true };
});

test('A7 the index names every record, and every record has a row', () => {
    const index = read('README.md');
    const rows = index.split('\n').filter((l) => /^\| \d{4} \|/.test(l));
    if (rows.length !== 11) return { success: false, error: `index has ${rows.length} record rows, expected 11` };
    for (const rel of records()) {
        const number = rel.slice(0, 4);
        const slug = rel.replace(/\.md$/, '');
        const row = rows.find((l) => l.startsWith('| ' + number + ' |'));
        if (!row) return { success: false, error: `${rel} has no index row` };
        const linksFile = row.includes('](' + rel + ')');
        const linksPermalink = row.includes('](/vant/adr/' + slug + ')');
        if (!linksFile && !linksPermalink) return { success: false, error: `the row for ${number} does not link ${rel}` };
    }
    return { success: true };
});

test('A8 the template carries the six sections, the frontmatter and no dash class', () => {
    const file = path.join(ADR_DIR, 'TEMPLATE.md');
    if (!fs.existsSync(file)) return { success: false, error: 'docs/adr/TEMPLATE.md is missing' };
    const text = fs.readFileSync(file, 'utf8');
    for (const section of REQUIRED_SECTIONS) {
        if (!text.includes(section)) return { success: false, error: `TEMPLATE.md does not show the "${section}" section` };
    }
    if (!/^permalink:\s*\/adr\//m.test(text)) return { success: false, error: 'TEMPLATE.md has no /adr permalink' };
    if (/[\u2013\u2014]/.test(text)) return { success: false, error: 'TEMPLATE.md uses an em dash or an en dash' };
    return { success: true };
});

test('A9 the pull-request template asks for a record on a security-relevant change', () => {
    const file = path.join(ROOT, '.github', 'pull_request_template.md');
    if (!fs.existsSync(file)) return { success: false, error: '.github/pull_request_template.md is missing' };
    const text = fs.readFileSync(file, 'utf8');
    const section = text.split('## Security-relevant change')[1];
    if (!section) return { success: false, error: 'the pull request template has no "## Security-relevant change" section' };
    const asks = section.split('\n## ')[0];
    if (!/docs\/adr\/TEMPLATE\.md/.test(asks)) {
        return { success: false, error: 'the security section does not point at docs/adr/TEMPLATE.md' };
    }
    if (!/^- \[ \] .*ADR/m.test(asks)) {
        return { success: false, error: 'the security section has no unchecked ADR box' };
    }
    return { success: true };
});

console.log('\n--- RESULTS ---\n');
console.log(`  Passed:  ${results.passed}`);
console.log(`  Failed:  ${results.failed}`);
process.exit(results.failed > 0 ? 1 : 0);
