#!/usr/bin/env node
/**
 * MCP docs coverage gate (docs pass 191 follow-through, pass 192).
 *
 * Every non-dispositioned tool registered in lib/mcp.js must have a real
 * description in docs/reference/mcp-tools.md, not just a name mention.
 * Accepted description shapes:
 *   - a tool table row with a "What it does" (or "Description") cell
 *   - a heading section for the tool followed by descriptive prose
 *   - a code example with an explanatory `#` comment on the same line
 *   - a bullet like `- `name`: description`
 *
 * A bare name in a code block, prose sentence, or param-only table row does
 * not count. This keeps the original guarantee (no registered tool is
 * missing from the reference) and raises the bar: the page must say what the
 * tool does. The registry description is the source for new descriptions.
 *
 * Dispositions (below) are tools where "not in the catalog" is the
 * documented intent: internal/test seams hidden from the public table.
 * Anything else = exit 1 with the undescribed list inline.
 *
 * Exit 0 = every catalog tool described; exit 1 = gaps (with names).
 */
const fs = require('fs');
const path = require('path');

// (T1205-VANT-Z1KKV) This is a static docs coverage gate that loads the MCP
// module to read its tool registry; it is not a standalone runtime sandbox, so
// do not let default-deny state hydration refuse the registry scan.
if (process.env.VANT_GATE_STRICT === undefined) process.env.VANT_GATE_STRICT = '0';

const ROOT = path.resolve(__dirname, '..');
const DOC = path.join(ROOT, 'docs', 'reference', 'mcp-tools.md');

const dispositions = {
    // lib/mcp.js internal seams, not user-facing catalog entries.
    // Each is load-bearing machinery (the umbrella caller, the test-DI
    // seams, the e2e server hook). Documenting them per-verb would claim
    // a public contract that is deliberately reserved for lib callers.
};

const MIN_LENGTH = 8;
const MIN_WORDS = 2;

function isDescription(value) {
    const clean = String(value || '')
        .replace(/[`*_\[\]()]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    return clean.length >= MIN_LENGTH && clean.split(' ').filter(Boolean).length >= MIN_WORDS;
}

/** Split a markdown table row into cells, keeping `\|` inside a cell. */
function rowCells(line) {
    const cells = [];
    let current = '';
    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === '\\' && line[i + 1] === '|') {
            current += '|';
            i++;
            continue;
        }
        if (ch === '|') {
            cells.push(current);
            current = '';
            continue;
        }
        current += ch;
    }
    cells.push(current);
    if (cells.length && cells[0].trim() === '') cells.shift();
    if (cells.length && cells[cells.length - 1].trim() === '') cells.pop();
    return cells.map((cell) => cell.trim());
}

/** Split a code example into the call and its trailing `#` comment, ignoring `#` inside quotes. */
function codeComment(line) {
    let quote = null;
    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (quote) {
            if (ch === quote && line[i - 1] !== '\\') quote = null;
        } else if (ch === '"' || ch === "'") {
            quote = ch;
        } else if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
            return { code: line.slice(0, i), comment: line.slice(i + 1).trim() };
        }
    }
    return { code: line, comment: '' };
}

function isTableSeparator(line) {
    return /^\|\s*:?-{2,}/.test(line);
}

function main() {
    const doc = fs.readFileSync(DOC, 'utf8');
    const lines = doc.split('\n');

    // Require the lib lazily; the registry self-assembles on require.
    const mcp = require(path.join(ROOT, 'lib', 'mcp.js'));
    const tools = [...mcp.methods.entries()]
        .filter(([n]) => !n.startsWith('_'))
        .map(([n]) => n);
    const toolSet = new Set(tools);

    const described = new Set();
    const mark = (name, kind) => {
        if (toolSet.has(name)) described.add(name);
    };

    // 1. Tool table rows with a description cell.
    for (let i = 0; i < lines.length; i++) {
        if (!lines[i].startsWith('|') || i + 1 >= lines.length || !isTableSeparator(lines[i + 1])) continue;
        const header = rowCells(lines[i]);
        const toolCol = header.findIndex((cell) => /^Tool$/i.test(cell));
        const descCol = header.findIndex((cell) => /^(Description|What it does|What)$/i.test(cell));
        let j = i + 2;
        for (; j < lines.length && lines[j].startsWith('|'); j++) {
            if (toolCol < 0 || descCol < 0 || toolCol === descCol) continue;
            const cells = rowCells(lines[j]);
            const name = String(cells[toolCol] || '').replace(/`/g, '').trim();
            if (isDescription(cells[descCol])) mark(name, 'table');
        }
        i = j - 1;
    }

    // 2. Heading sections for a tool followed by descriptive prose.
    for (let i = 0; i < lines.length; i++) {
        if (!/^#{2,4}\s+/.test(lines[i])) continue;
        const heading = lines[i].replace(/^#{2,4}\s+/, '').replace(/`/g, '');
        const headingTools = tools.filter((name) => new RegExp('(^|[^a-zA-Z0-9_])' + name + '([^a-zA-Z0-9_]|$)').test(heading));
        if (!headingTools.length) continue;
        for (let j = i + 1; j < Math.min(lines.length, i + 12); j++) {
            const text = lines[j].trim();
            if (!text) continue;
            if (/^#{1,6}\s/.test(text) || text.startsWith('**Params') || text.startsWith('```') || text.startsWith('|') || text.startsWith('---')) break;
            if (isDescription(text)) {
                for (const name of headingTools) mark(name, 'heading');
                break;
            }
        }
    }

    // 3. Code example lines with an explanatory comment.
    for (const line of lines) {
        const { code, comment } = codeComment(line);
        if (!isDescription(comment)) continue;
        for (const name of tools) {
            if (new RegExp('(^|[^a-zA-Z0-9_])' + name + '\\s*\\(').test(code)) mark(name, 'comment');
        }
    }

    // 4. Bullet items with a description.
    for (const line of lines) {
        const match = line.match(/^\s*(?:[-*]|\d+\.)\s+`?([a-zA-Z_][\w]*)`?\s*[:\-]\s*(.+)$/);
        if (match && toolSet.has(match[1]) && isDescription(match[2])) mark(match[1], 'bullet');
    }

    const missing = tools.filter((t) => dispositions[t] === undefined && !described.has(t));
    const registered = tools.length;
    const disposed = tools.filter((t) => dispositions[t] !== undefined).length;
    const covered = registered - missing.length - disposed;

    if (missing.length > 0) {
        console.error(`MCP DOCS COVERAGE: FAIL (${missing.length} of ${registered} registered tools lack a real description)`);
        console.error('  Describe each in docs/reference/mcp-tools.md with a tool table row');
        console.error('  ("What it does" cell), a heading section with prose, a code example');
        console.error('  with an explanatory # comment, or a bullet with a description. A bare');
        console.error('  name mention does not count. Or add a disposition in');
        console.error('  scripts/check-mcp-coverage.js explaining why it stays out.');
        for (const t of missing) console.error('  - ' + t);
        process.exit(1);
    }

    console.log(`MCP DOCS COVERAGE: PASS (${covered} documented + ${disposed} dispositioned = ${registered} registered tools)`);
    process.exit(0);
}

main();
