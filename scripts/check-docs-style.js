#!/usr/bin/env node
/**
 * Docs style linter for the QC pass. Checks every docs/*.md file:
 *   - every opening code fence carries a language tag (closing fences exempt)
 *   - no heading level skips (h1 -> h3)
 *   - exactly one H1 per page, counted outside code fences (ATX, setext
 *     underlines and raw <h1> tags all count - the docs half's poststruct
 *     equivalent; a fragment with zero or two H1s is a structural bug)
 *   - no trailing whitespace
 *   - no tabs in prose (frontmatter/markdown)
 *   - no em/en dashes in prose (voice rule; use hyphen). CHANGELOG exempt.
 *   - no emoji/dingbat glyphs in prose. CHANGELOG exempt.
 *   - pipe-table shape: lines starting with | must end with |; no pipes
 *     in headings; no bullets ending with | (broken-table residue)
 * Exit 1 on findings.
 *
 * `--json` (vant#558) answers the one machine shape from scripts/gate-json.js
 * (`docs-style`); without it the human output is byte-identical to before.
 */
const fs = require('fs');
const path = require('path');
const gateJson = require('./gate-json');
const ROOT = path.resolve(__dirname, '..');
const DOCS = path.join(ROOT, 'docs');
const json = gateJson.wantsJson();

// Voice-rule exempt file: historical changelog entries keep their punctuation.
const VOICE_EXEMPT = /CHANGELOG\.md$/;

const files = [];
(function walk(d) {
    for (const f of fs.readdirSync(d, { withFileTypes: true })) {
        const p = d + '/' + f.name;
        if (f.isDirectory() && f.name !== '_data' && f.name !== '_layouts' && f.name !== '_plugins' && f.name !== 'node_modules') walk(p);
        else if (f.name.endsWith('.md')) files.push(p);
    }
})(DOCS);

let issues = 0;
const found = [];
/** Record one finding: the human line, and the same words in the JSON shape. */
function note(code, file, line, message) {
    issues++;
    found.push(gateJson.finding(code, path.relative(ROOT, file), line, message));
    if (!json) {
        const where = line ? `${file.replace(DOCS + '/', '')}:${line}` : file.replace(DOCS + '/', '');
        console.log(`${where} ${message}`);
    }
}
for (const f of files) {
    const rel = f.replace(DOCS + '/', '');
    const text = fs.readFileSync(f, 'utf8').replace(/\r\n/g, '\n');
    const lines = text.split('\n');
    let fmEnd = -1;
    if (lines[0] !== undefined && lines[0].trim() === '---') {
        let j = 1;
        while (j < lines.length && lines[j].trim() !== '---') j++;
        fmEnd = j < lines.length ? j : lines.length;
    }
    let fence = null;
    let lastHeading = 0;
    const h1s = [];
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const n = i + 1;
        const fm = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
        if (fm) {
            if (!fence) {
                if (!fm[2].trim()) note('fence-language', f, n, 'opening fence missing language tag');
                fence = { char: fm[1][0], len: fm[1].length };
            } else if (fm[1][0] === fence.char && fm[1].length >= fence.len && !fm[2].trim()) {
                fence = null;
            }
            continue;
        }
        if (fence) continue;
        if (/[ \t]+$/.test(line)) note('trailing-whitespace', f, n, 'trailing whitespace');
        if (/\t/.test(line)) note('tab', f, n, 'tab character');
        if (!VOICE_EXEMPT.test(rel)) {
            if (/[\u2013\u2014]/.test(line)) note('dash', f, n, 'em/en dash (use hyphen)');
            // Arrows, dingbats, emoji blocks, variation selectors. Math symbols
            // (U+2200-22FF) are allowed: >= and infinity are technical notation.
            // Glyphs inside inline-code spans are literal data values (e.g. theme
            // icon tables), not prose decoration, so strip spans before checking.
            const prose = line.replace(/`[^`]*`/g, '');
            if (/[\u2190-\u21FF\u2300-\u23FF\u25A0-\u25FF\u2600-\u27BF\uFE0F]|\uD83C[\uDF00-\uDFFF]|\uD83E[\uDD00-\uDDFF]/.test(prose)) note('glyph', f, n, 'emoji/glyph in prose');
        }
        // Broken pipe-table residue (earlier automated pass exploded rows):
        // "| a" newline "- b |" pattern and headings that swallowed cells.
        if (/^\|.*[^|\s]\s*$/.test(line) && !/^\|[\s|:-]*$/.test(line)) note('pipe-line', f, n, 'pipe line does not end with | (broken table)');
        if (/^- .*\|\s*$/.test(line)) note('pipe-bullet', f, n, 'bullet ends with | (broken table)');
        if (/^#{1,6}\s.*\|/.test(line)) note('pipe-heading', f, n, 'pipe character in heading (broken table)');
        if (i > fmEnd) {
            const h = line.match(/^ {0,3}(#{1,6})(?=\s|$)/);
            if (h) {
                const level = h[1].length;
                if (lastHeading && level > lastHeading + 1) {
                    note('heading-skip', f, n, `heading skips h${lastHeading} to h${level}`);
                }
                lastHeading = level;
                if (level === 1) h1s.push(n);
            } else if (/^ {0,3}=+\s*$/.test(line) && i > 0 && i - 1 > fmEnd && lines[i - 1].trim() && !/^ {0,3}#/.test(lines[i - 1])) {
                h1s.push(i);
            } else {
                const raw = line.replace(/`[^`]*`/g, '').match(/<h1(?=[\s>])/gi) || [];
                for (let k = 0; k < raw.length; k++) h1s.push(n);
            }
        }
    }
    if (h1s.length === 0) note('missing-h1', f, null, 'no H1 - every docs page opens with one');
    else if (h1s.length > 1) note('multiple-h1', f, h1s[1], `${h1s.length} H1s (lines ${h1s.join(', ')}) - one H1 per page`);
}

if (json) {
    const answer = gateJson.report('docs-style', files.length, found);
    gateJson.emit(answer);
    process.exit(gateJson.exitCode(answer));
}
console.log(issues === 0
    ? 'DOCS STYLE: PASS (' + files.length + ' files)'
    : 'DOCS STYLE: FAIL (' + issues + ' issues)');
process.exit(issues === 0 ? 0 : 1);
