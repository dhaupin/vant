'use strict';

/**
 * CLI text layout.
 *
 * The `vant` banner is a hand-authored table in `bin/vant.js`, so every row a
 * later pass added landed at a column of its own: `vant health` sat one space
 * right of `vant load`, `vant geometry` three right of `vant islands`, and six
 * rows were written with a single space before their description. The first
 * thing a new install prints read as broken formatting.
 *
 * `alignCommandRows()` realigns each run of rows (one block, one indent) to that
 * block's own column, and gives top-level blocks a shared floor so the banner
 * reads as one table. It is a pure string function: prose, headings, example
 * invocations and comments pass through untouched, so the banner stays readable
 * in source while the printed table cannot go ragged again.
 */

const WIDE = /^( +)(vant \S.*?)( {2,})(\S.*)$/;
// A handful of rows were authored with ONE space before a capitalised
// description. Keeping them in the table beats leaving them stranded beside an
// aligned block; a command never carries a capitalised second word, so this
// cannot swallow a subcommand (`vant test core` stays a two-word command).
const TIGHT = /^( +)(vant [a-z0-9-]+)( )([A-Z(].*)$/;

const TOP_LEVEL_COLUMN = 20;

function rowOf(line) {
    const m = WIDE.exec(line) || TIGHT.exec(line);
    if (!m) return null;
    return { indent: m[1].length, cmd: m[2], gap: m[3].length, desc: m[4] };
}

function alignCommandRows(text) {
    const lines = String(text == null ? '' : text).split('\n');
    const out = [];
    let i = 0;
    while (i < lines.length) {
        const first = rowOf(lines[i]);
        if (!first) {
            out.push(lines[i]);
            i += 1;
            continue;
        }
        const indent = first.indent;
        const rows = [];
        let prevDescCol = 0;
        while (i < lines.length) {
            const r = rowOf(lines[i]);
            if (r && r.indent === indent) {
                prevDescCol = indent + r.cmd.length + r.gap;
                rows.push({ cmd: r.cmd, desc: r.desc, descCol: prevDescCol });
                i += 1;
                continue;
            }
            // A continuation line is indented to its own row's description column.
            const cont = /^( +)(\S.*)$/.exec(lines[i]);
            if (cont && rows.length && cont[1].length === prevDescCol && cont[1].length > indent) {
                rows.push({ cont: cont[2] });
                i += 1;
                continue;
            }
            break;
        }
        const counts = new Map();
        for (const row of rows) {
            if (row.descCol) counts.set(row.descCol, (counts.get(row.descCol) || 0) + 1);
        }
        // Keep the block's own column when it already fits its longest command;
        // otherwise widen. The modal column wins over an outlier so one row
        // pushed right does not drag the whole block with it.
        const authored = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0];
        const longest = rows.reduce((n, row) => (row.cmd ? Math.max(n, row.cmd.length) : n), 0);
        const floor = indent === 2 ? TOP_LEVEL_COLUMN : 0;
        const target = Math.max(indent + longest + 2, authored ? authored[0] : 0, floor);
        for (const row of rows) {
            if (row.cont !== undefined) out.push(' '.repeat(target) + row.cont);
            else out.push(' '.repeat(indent) + row.cmd + ' '.repeat(target - indent - row.cmd.length) + row.desc);
        }
    }
    return out.join('\n');
}

/**
 * Draw a three-line box whose middle row is padded to the border's width.
 *
 * The banner hardcoded both boxes, and both drifted one column off the border
 * (the title row was 40 columns inside a 41-column box; the node banner was 42
 * inside 41). Derive every row from one width instead, so a longer version
 * string or a reworded title cannot break the frame again.
 */
function boxTitle(title, { width = 39, leftPad = 9 } = {}) {
    const inner = Math.max(width, leftPad + title.length);
    const right = inner - leftPad - title.length;
    return [
        `╔${'═'.repeat(inner)}╗`,
        `║${' '.repeat(leftPad)}${title}${' '.repeat(right)}║`,
        `╚${'═'.repeat(inner)}╝`,
    ];
}

/**
 * One source of truth for the `vant sync --push` precondition.
 *
 * Both the `vant init` cheat sheet and `vant sync --help` print this exact
 * sentence. tests/sync-push-precondition.test.js pins that the two outputs
 * still agree.
 */
const SYNC_PUSH_PRECONDITION = 'First make a git checkout with a remote: run `git init` and add a remote.';

function syncCheatSheetLines() {
    return [
        '  3. SLEEP  ' + SYNC_PUSH_PRECONDITION,
        '            Then: vant sync --push "message"   # commit + push the brain',
    ];
}

function syncHelpLines() {
    return [
        '  Before --push:',
        '    ' + SYNC_PUSH_PRECONDITION,
    ];
}

module.exports = {
    alignCommandRows,
    boxTitle,
    TOP_LEVEL_COLUMN,
    SYNC_PUSH_PRECONDITION,
    syncCheatSheetLines,
    syncHelpLines,
};
