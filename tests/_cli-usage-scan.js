'use strict';
/**
 * The CLI usage-exit scan (one owner, two consumers).
 *
 * `tests/cli-usage-exit.test.js` runs it over bin/ and `tests/audit-round52-cliusage.test.js`
 * pins it against fixtures, so the class scan and the shape it enforces cannot
 * drift apart.
 *
 * The law (AGENTS.md): a USAGE refusal exits 2, `--help` exits 0, and a RUNTIME
 * failure keeps exit 1.
 *
 * (round 52) The scan used to look back a flat three lines for a usage print,
 * which attributed an UNRELATED usage branch to a later refusal exit: 
 * `bin/notices.js:98` prints `bridge refused (not_found)` and exits 1 two lines
 * under a `Usage: vant notices bridge <topic>` site, and the scan called the
 * refusal a usage-exit-1. The lookback now stops at a statement boundary, so a
 * usage print belongs to the exit only when they are in the same block (or on
 * the same line) — which is the actual shape of the bug the sweep closed.
 */

const fs = require('fs');
const path = require('path');

const USAGE_SHAPE = [
    /console\.(?:error|log)\(\s*[`'\"](?:Usage|usage):/,
    /\busage\(\)\s*;/,
    /Unknown (?:subcommand|action|verb|option)\b/i,
];

// A block that names a runtime condition is a runtime failure that happens to
// sit near usage text (e.g. "Input image not found" above the command shape).
const RUNTIME_TELL = /not found|Not found|Not registered|not registered|failed/i;

// Ends the attribution window: a completed statement or a block delimiter
// between the usage print and the exit means they are not the same refusal.
const STATEMENT_BOUNDARY = /;|\{|\}/;

/** Offender lines (`file:line`) in one source string. */
function scanUsageExits(source, filename = '<source>') {
    const lines = String(source).split('\n');
    const offenders = [];
    lines.forEach((ln, i) => {
        if (!/process\.exit\(1\)/.test(ln)) return;
        // A named runtime condition anywhere in the neighbourhood (the flat
        // window the scan always used) makes this a runtime failure that
        // happens to print the command shape - exempt, whatever branch it is in.
        const flat = lines.slice(Math.max(0, i - 3), i + 1).join(' ');
        if (RUNTIME_TELL.test(flat)) return;
        // Otherwise attribute a usage print to the exit only when they share a
        // block: same line, then contiguous preceding lines with no completed
        // statement between them. An unrelated usage branch above a refusal
        // must not be charged to the refusal.
        for (let start = i; start >= Math.max(0, i - 3); start--) {
            if (start < i) {
                const between = lines.slice(start + 1, i);
                if (between.some((b) => STATEMENT_BOUNDARY.test(b))) break;
            }
            const window = lines.slice(start, i + 1).join(' ');
            if (USAGE_SHAPE.some((re) => re.test(window))) {
                offenders.push(filename + ':' + (i + 1));
                return;
            }
        }
    });
    return offenders;
}

/** Offender lines across every .js bin. */
function scanBinDir(binDir) {
    const offenders = [];
    for (const f of fs.readdirSync(binDir).filter((n) => n.endsWith('.js')).sort()) {
        offenders.push(...scanUsageExits(fs.readFileSync(path.join(binDir, f), 'utf8'), f));
    }
    return offenders;
}

module.exports = { scanUsageExits, scanBinDir, USAGE_SHAPE, RUNTIME_TELL, STATEMENT_BOUNDARY };
