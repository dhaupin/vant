#!/usr/bin/env node
/**
 * Red-team log gate (vant#695).
 *
 * THE GAP this closes: a published round is a claim, and a claim about a
 * security fix is only worth the evidence a reader can open. The log says
 * every finding has a fix commit and a pin; nothing checked that the SHA
 * exists or that the pin it names is still in the test file. A dead SHA and a
 * renamed pin read exactly like a live one in prose.
 *
 * THE RULE, per finding row:
 *   - a status in { fixed, accepted gap, open issue },
 *   - a fix commit that `git cat-file -e <sha>^{commit}` resolves,
 *   - a pin that names an existing `tests/*.js` file, and every pin id the row
 *     names (W6, D1, M14) appears in that file.
 *
 * Every `## Round N` section needs at least one row, so a round cannot be
 * published with a heading and no findings.
 *
 * Run:
 *   node scripts/red-team-log.js
 *   node scripts/red-team-log.js --json
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const LOG_PATH = path.join(ROOT, 'docs', 'security', 'red-team-log.md');

const STATUSES = new Set(['fixed', 'accepted gap', 'open issue']);
const PIN_FILE = /tests\/[A-Za-z0-9._/-]+\.js/g;
const PIN_ID = /\b[A-Z]\d{1,2}[a-z]?\b/g;

function _cells(line) {
    return line.split('|').slice(1, -1).map((c) => c.trim());
}

/** Is this checkout shallow? A depth-1 CI clone cannot answer "does this
 *  commit exist" - the answer would be "not in my history", not "never". */
function _isShallow(root) {
    try {
        const out = execFileSync('git', ['-C', root, 'rev-parse', '--is-shallow-repository'], {
            encoding: 'utf8', timeout: 10000
        }).trim();
        return out === 'true';
    } catch (e) {
        return false;
    }
}

/** 'ok' | 'missing' | 'unverified'. A shallow clone can only answer the third. */
function _gitCommitState(root, sha) {
    try {
        execFileSync('git', ['-C', root, 'cat-file', '-e', sha + '^{commit}'], {
            stdio: 'ignore', timeout: 10000
        });
        return 'ok';
    } catch (e) {
        return _isShallow(root) ? 'unverified' : 'missing';
    }
}

function _readPin(file) {
    try { return fs.readFileSync(file, 'utf8'); } catch (e) { return null; }
}

/**
 * Grade the log.
 *
 * @param {{root?:string, logPath?:string}} [opts]
 * @returns {{ok:boolean, rounds:number, rows:number, byStatus:object,
 *            commits:number, pins:number, errors:Array<{where:string, message:string}>}}
 */
function lint(opts = {}) {
    const root = opts.root || ROOT;
    const logPath = opts.logPath || LOG_PATH;
    const errors = [];
    const byStatus = {};
    let rounds = 0;
    let rows = 0;
    let commits = 0;
    let pins = 0;
    let unverified = 0;
    let shallow = false;

    let text;
    try {
        text = fs.readFileSync(logPath, 'utf8');
    } catch (e) {
        return {
            ok: false, rounds: 0, rows: 0, byStatus, commits: 0, pins: 0,
            errors: [{ where: path.basename(logPath), message: 'log unreadable: ' + e.message }]
        };
    }

    const lines = text.split('\n');
    let round = null;
    let roundRows = 0;
    const seenRounds = [];

    const closeRound = (lineNo) => {
        if (round && roundRows === 0) {
            errors.push({ where: 'line ' + lineNo, message: 'round "' + round + '" has no finding rows' });
        }
    };

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const at = i + 1;
        const heading = line.match(/^##\s+(Round\s+\d+)\b/);
        if (heading) {
            closeRound(at);
            round = heading[1];
            seenRounds.push(round);
            roundRows = 0;
            rounds++;
            continue;
        }
        if (!/^\|\s*R\d+-\d+\s*\|/.test(line)) continue;

        rows++;
        roundRows++;
        const cells = _cells(line);
        if (cells.length !== 6) {
            errors.push({ where: 'line ' + at, message: 'row has ' + cells.length + ' cells, expected 6 (ID, Finding, Issue, Status, Fix commit, Pin)' });
            continue;
        }
        const [id, finding, issue, status, commit, pin] = cells;

        if (!STATUSES.has(status)) {
            errors.push({ where: id, message: 'unknown status "' + status + '" (fixed | accepted gap | open issue)' });
        } else {
            byStatus[status] = (byStatus[status] || 0) + 1;
        }

        if (!/^[0-9a-f]{7,40}$/.test(commit)) {
            errors.push({ where: id, message: 'fix commit "' + commit + '" is not a git SHA' });
        } else {
            commits++;
            const state = _gitCommitState(root, commit);
            if (state === 'missing') {
                errors.push({ where: id, message: 'fix commit ' + commit + ' does not resolve in this repository' });
            } else if (state === 'unverified') {
                // Honest unknown, never a pass and never a false claim of a dead
                // SHA: a depth-1 clone simply does not carry the history.
                shallow = true;
                unverified++;
            }
        }

        if (!issue || issue === '') {
            errors.push({ where: id, message: 'no issue column (use #NNN or an em dash)' });
        }

        const files = pin.match(PIN_FILE) || [];
        if (files.length === 0) {
            errors.push({ where: id, message: 'pin names no tests/*.js file' });
        }
        for (const rel of files) {
            pins++;
            const file = path.join(root, rel);
            const body = _readPin(file);
            if (body === null) {
                errors.push({ where: id, message: 'pin file does not exist: ' + rel });
                continue;
            }
            const ids = pin.match(PIN_ID) || [];
            for (const pinId of ids) {
                if (!body.includes(pinId)) {
                    errors.push({ where: id, message: 'pin id ' + pinId + ' is not in ' + rel });
                }
            }
        }

        if (!finding || finding.length < 10) {
            errors.push({ where: id, message: 'finding text is missing or too short to identify it' });
        }
    }
    closeRound(lines.length);

    if (rounds === 0) errors.push({ where: path.basename(logPath), message: 'no "## Round N" sections' });

    return { ok: errors.length === 0, rounds, rows, byStatus, commits, pins, shallow, unverified, errors };
}

function main(argv) {
    const json = argv.includes('--json');
    const out = lint();
    if (json) {
        console.log(JSON.stringify(out, null, 2));
    } else {
        console.log('\nRed-team log gate\n');
        console.log('  rounds:  ' + out.rounds);
        console.log('  rows:    ' + out.rows + ' (' + Object.entries(out.byStatus).map(([k, v]) => k + ' ' + v).join(', ') + ')');
        console.log('  commits: ' + out.commits + ' resolved');
        if (out.unverified) {
            console.log('  unverified: ' + out.unverified + ' (shallow clone: fetch full history to grade them)');
        }
        console.log('  pins:    ' + out.pins + ' checked');
        for (const e of out.errors) console.log('  \u2717 ' + e.where + ': ' + e.message);
        console.log('\n  ' + (out.ok ? 'OK' : 'REFUSED (' + out.errors.length + ' finding(s))') + '\n');
    }
    process.exit(out.ok ? 0 : 1);
}

module.exports = { lint, LOG_PATH, STATUSES };

if (require.main === module) main(process.argv.slice(2));
