#!/usr/bin/env node
/**
 * Agent separation gate (T1006-VANT-3GZ7V).
 *
 * mycelium runs three subagents - lane-scout (proposer), break-hunter
 * (falsifier) and vant-bridge (contract) - and states the reason plainly:
 * "Keeping them separate prevents one agent from both proposing and blessing a
 * lane." Its contract files carry the rule in prose. Vant has the runtime for
 * it (`lib/agents/separation.js` refuses a self sign-off) and, until now, no
 * way to grade a ROSTER.
 *
 * This gate grades descriptor files: a Markdown file with frontmatter that
 * declares what the agent is for. A descriptor that declares BOTH a propose
 * duty and a bless duty is refused - that agent is the rubber stamp.
 *
 *   duties: [propose, bless]        -> REFUSED (E_SELF_BLESSING_AGENT)
 *   duties: [propose]               -> fine
 *   duties: [] or absent            -> fine, reported as undeclared
 *
 * The duty vocabulary is fixed (lib/agents/separation.js DUTY_CLASSES) so a
 * roster cannot invent a synonym to slip past the gate. An empty directory is
 * an honest zero, not a pass: the census prints what it read.
 *
 * Usage:
 *   node scripts/agent-separation.js [dir] [--json]
 *
 * Exit: 0 clean, 1 findings, 2 usage.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const separation = require(path.join(ROOT, 'lib', 'agents', 'separation'));

/** Read a `key: value` out of YAML frontmatter, or null. */
function frontmatterValue(text, key) {
    const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
    if (!match) return null;
    // [ \t], not \s: \s would swallow the newline and read a YAML block list
    // (`duties:` then `  - propose`) as one inline value `- propose`.
    const line = new RegExp(`^${key}:[ \\t]*(\\S.*)$`, 'm').exec(match[1]);
    return line ? line[1].trim() : null;
}

/** Parse a duty declaration: `[a, b]`, `a, b`, or a YAML block list under the key. */
function parseDuties(text) {
    const inline = frontmatterValue(text, 'duties') || frontmatterValue(text, 'scope');
    if (inline) {
        const body = inline.replace(/^\[/, '').replace(/\]$/, '');
        return body.split(',').map((s) => s.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean);
    }
    const block = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
    if (!block) return [];
    const lines = block[1].split(/\r?\n/);
    const out = [];
    let inList = false;
    for (const line of lines) {
        if (/^(duties|scope):\s*$/.test(line)) { inList = true; continue; }
        if (inList) {
            const item = /^\s*-\s*(.+)$/.exec(line);
            if (item) out.push(item[1].trim().replace(/^['"]|['"]$/g, ''));
            else if (line.trim() && !/^\s/.test(line)) inList = false;
        }
    }
    return out;
}

/** Grade every descriptor in a directory. Missing directory = an empty census. */
function gradeDirectory(dir) {
    const results = [];
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return { dir, results, checked: 0 }; }
    for (const entry of entries) {
        if (!entry.isFile() || !/\.md$/i.test(entry.name)) continue;
        const file = path.join(dir, entry.name);
        let text = '';
        try { text = fs.readFileSync(file, 'utf8'); } catch (e) { continue; }
        const name = frontmatterValue(text, 'name') || entry.name.replace(/\.md$/i, '');
        const verdict = separation.checkDescriptor({ name, duties: parseDuties(text) });
        results.push({ file: path.relative(ROOT, file), ...verdict });
    }
    return { dir, results, checked: results.length };
}

function main(argv) {
    const json = argv.includes('--json');
    const dirArg = argv.find((a) => !a.startsWith('--')) || path.join('.agents', 'agents');
    const dir = path.isAbsolute(dirArg) ? dirArg : path.join(ROOT, dirArg);
    const census = gradeDirectory(dir);
    const refused = census.results.filter((r) => !r.allowed);
    if (json) {
        console.log(JSON.stringify({
            dir: path.relative(ROOT, dir) || '.',
            checked: census.checked,
            refused: refused.length,
            findings: refused,
            descriptors: census.results
        }, null, 2));
    } else {
        for (const r of refused) console.log(`  SEPARATION  ${r.file}: ${r.reason}`);
        const undeclared = census.results.filter((r) => r.undeclared).length;
        console.log(`\nSEPARATION: ${refused.length ? 'FAIL' : 'PASS'} (${census.checked} descriptor(s), ` +
            `${undeclared} undeclared, ${refused.length} refused) in ${path.relative(ROOT, dir) || '.'}`);
    }
    return refused.length ? 1 : 0;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));

module.exports = { frontmatterValue, parseDuties, gradeDirectory, main };
