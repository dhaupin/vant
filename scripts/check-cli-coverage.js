#!/usr/bin/env node
/**
 * CLI docs coverage gate (docs pass 191 follow-through, pass 192).
 *
 * Same contract as check-mcp-coverage.js, for the CLI: every binary in
 * bin/ that is a real user-facing command must have a real description in
 * docs/reference/cli.md, not just a name mention. Accepted description
 * shapes:
 *   - a command table row with a Description cell
 *   - a heading section for the command followed by descriptive prose
 *   - a code example with an explanatory `#` comment on the same line
 *
 * The dispatcher surface (vant <command>) maps 1:1 to bin/<command>.js,
 * so the reference page's "Every user-facing vant command" claim is
 * machine-checkable. Dispositions cover bins that are NOT routed
 * commands / not user-facing:
 *   - cli-standard: a REFERENCE doc rendered as text, explicitly "NOT a
 *     routed command" in its own header
 *   - vant: the dispatcher itself (it owns every other row); documenting
 *     "vant vant" is noise
 *   - test-core / summary / watch (bin): internal helpers invoked by
 *     scripts or already covered under a different name in the doc
 *
 * Anything else = exit 1 with the undescribed list.
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DOC = path.join(ROOT, 'docs', 'reference', 'cli.md');

const dispositions = {
    // Text of a reference doc itself - header says NOT a routed command.
    'cli-standard': 'reference text rendered as bin; explicitly not routed',
    // The dispatcher: every other row IS "vant <x>". No self-row.
    'vant': 'the dispatcher itself',
    // Internal test helper invoked via package scripts/docs, not a user verb.
    'test-core': 'internal CI test driver',
    // Internal CI smoke helper (tests/ci.js consumes it, not humans).
    'summary': 'internal CI summary helper',
    // bot.js is documented as `vant telegram` (the routed command);
    // the row notes the module is the Telegram bot.
    'bot': 'documented as `vant telegram` (routed name)',
    // mesh-status.js is the module behind the `vant mesh` command; cli.md
    // documents the routed forms (`vant mesh`, `vant mesh status`), so this
    // bin needs no separate row (same pattern as bot.js).
    'mesh-status': 'documented as `vant mesh status` (routed name)',
    // agent-spawner.js / test-all.js are now doc-row'd by routed+file name
    // (pass 192), so no disposition needed - left here as an example.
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

function commandPattern(name) {
    // Match `vant <name>` or `bin/<name>.js` without matching a longer command.
    return new RegExp('(?:vant\\s+' + name + '(?![a-zA-Z0-9_-])|bin/' + name + '\\.js)');
}

function main() {
    const doc = fs.readFileSync(DOC, 'utf8');
    const lines = doc.split('\n');
    const bins = fs.readdirSync(path.join(ROOT, 'bin'))
        .filter((f) => f.endsWith('.js'))
        .map((f) => f.replace(/\.js$/, ''));
    const binSet = new Set(bins);
    const described = new Set();
    const mark = (name) => {
        if (binSet.has(name)) described.add(name);
    };

    // 1. Command table rows with a Description cell.
    for (let i = 0; i < lines.length; i++) {
        if (!lines[i].startsWith('|') || i + 1 >= lines.length || !isTableSeparator(lines[i + 1])) continue;
        const header = rowCells(lines[i]);
        const descCol = header.findIndex((cell) => /^(Description|What it does|What)$/i.test(cell));
        let j = i + 2;
        for (; j < lines.length && lines[j].startsWith('|'); j++) {
            if (descCol < 0) continue;
            const cells = rowCells(lines[j]);
            const command = cells[0] || '';
            if (!isDescription(cells[descCol])) continue;
            const rowText = cells.join(' ');
            for (const name of bins) {
                // A routed alias row maps its bin file in the description cell
                // (for example `vant hybrid` routes bin/hybrid-sync.js).
                const binFile = new RegExp('bin/' + name + '\\.js');
                if (commandPattern(name).test(command) || binFile.test(rowText)) mark(name);
            }
        }
        i = j - 1;
    }

    // 2. Heading sections for a command followed by descriptive prose.
    for (let i = 0; i < lines.length; i++) {
        if (!/^#{2,4}\s+/.test(lines[i])) continue;
        const heading = lines[i];
        const headingBins = bins.filter((name) => commandPattern(name).test(heading));
        if (!headingBins.length) continue;
        for (let j = i + 1; j < Math.min(lines.length, i + 12); j++) {
            const text = lines[j].trim();
            if (!text) continue;
            if (/^#{1,6}\s/.test(text) || text.startsWith('```') || text.startsWith('|') || text.startsWith('---')) break;
            if (isDescription(text)) {
                for (const name of headingBins) mark(name);
                break;
            }
        }
    }

    // 3. Code example lines with an explanatory comment.
    for (const line of lines) {
        const { code, comment } = codeComment(line);
        if (!isDescription(comment)) continue;
        for (const name of bins) {
            if (commandPattern(name).test(code)) mark(name);
        }
    }

    const disposedSet = new Set(Object.keys(dispositions).filter((name) => binSet.has(name)));
    const missing = bins.filter((b) => !disposedSet.has(b) && !described.has(b));
    const covered = bins.length - missing.length - disposedSet.size;

    if (missing.length > 0) {
        console.error(`CLI DOCS COVERAGE: FAIL (${missing.length} of ${bins.length} bin CLIs lack a real description in docs/reference/cli.md)`);
        console.error('  Describe each with a command table row (Description cell), a heading');
        console.error('  section with prose, or a code example with an explanatory # comment.');
        console.error('  A bare name mention does not count. Or add a disposition with the');
        console.error('  reason in scripts/check-cli-coverage.js.');
        for (const b of missing) console.error('  - ' + b);
        process.exit(1);
    }

    console.log(`CLI DOCS COVERAGE: PASS (${covered} documented + ${disposedSet.size} dispositioned = ${bins.length} bins)`);
    process.exit(0);
}

main();
