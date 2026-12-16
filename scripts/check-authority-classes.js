#!/usr/bin/env node
/**
 * Guest authority classification gate.
 *
 * Every MCP handler that calls `_assertNotGuestAuthority` or `_assertNotGuest`
 * must also be admin-class in `lib/guests.js`. If a tool is guarded only in its
 * handler, a guest can still reach it through the door; the door and handler
 * must agree on one verdict.
 *
 * The scan also checks that its known authority family is still detected, so
 * a broken regex or moved helper fails the gate instead of passing empty.
 *
 * Usage:
 *   node scripts/check-authority-classes.js
 *   node scripts/check-authority-classes.js --mcp /tmp/fixture-mcp.js
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DEFAULT_MCP = path.join(ROOT, 'lib', 'mcp.js');

// Known authority verbs used as a scan-rot guard. These already ship with
// handler guards; if the scan stops seeing them, the scan is broken.
const KNOWN_AUTHORITY = [
    'trust_record',
    'trust_setRequired',
    'teams_createOrg',
    'teams_assign',
    'auth_create',
    'sudo_grant',
    'market_skill_gate',
    'guest_issue',
    'pairing_voucher_generate',
    'security_pipeline_report'
];

const TOOL_DECL = /_methods\.set\(\s*(['"])([A-Za-z0-9_.:-]+)\1\s*,\s*\{/g;
const GUARD_CALL = /(?:^|[^a-zA-Z0-9_.$])(_assertNotGuestAuthority|_assertNotGuest)\s*\(/g;

/** Find all tool names whose handler body calls either guest guard. */
function scanGatedTools(src) {
    const tools = [];
    let match;
    TOOL_DECL.lastIndex = 0;
    while ((match = TOOL_DECL.exec(src))) {
        tools.push({ name: match[2], start: match.index, declEnd: TOOL_DECL.lastIndex });
    }

    const gated = [];
    for (let i = 0; i < tools.length; i++) {
        const body = src.slice(tools[i].declEnd, i + 1 < tools.length ? tools[i + 1].start : src.length);
        let hit = false;
        let m;
        GUARD_CALL.lastIndex = 0;
        while ((m = GUARD_CALL.exec(body))) {
            if (/function\s*$/.test(body.slice(Math.max(0, m.index - 12), m.index))) continue;
            hit = true;
        }
        if (hit) gated.push(tools[i].name);
    }
    return gated;
}

/** Return a list of classification failures for one mcp source string. */
function checkAuthorityClasses(src, classify, known) {
    const gated = scanGatedTools(src);
    const missed = (known || KNOWN_AUTHORITY).filter((tool) => !gated.includes(tool));
    const misclassified = gated.filter((tool) => classify(tool) !== 'admin');
    return { gated, missed, misclassified };
}

function parseArgs(argv) {
    const out = { mcp: DEFAULT_MCP };
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--mcp' && argv[i + 1]) {
            out.mcp = path.resolve(argv[++i]);
        } else if (argv[i] === '--help' || argv[i] === '-h') {
            out.help = true;
        } else {
            throw new Error('Unknown argument: ' + argv[i]);
        }
    }
    return out;
}

function main() {
    let args;
    try {
        args = parseArgs(process.argv.slice(2));
    } catch (e) {
        console.error('AUTHORITY CLASSIFICATION: ' + e.message);
        process.exit(1);
    }
    if (args.help) {
        console.log('Usage: node scripts/check-authority-classes.js [--mcp <path>]');
        return;
    }

    const guests = require(path.join(ROOT, 'lib', 'guests.js'));
    const src = fs.readFileSync(args.mcp, 'utf8');
    const result = checkAuthorityClasses(src, (tool) => guests.classifyTool(tool));

    if (result.missed.length) {
        console.error('AUTHORITY CLASSIFICATION: FAIL (scan rot: known gated tools not found: ' + result.missed.join(', ') + ')');
        process.exit(1);
    }
    if (result.misclassified.length) {
        console.error('AUTHORITY CLASSIFICATION: FAIL (handler-guarded verbs are not admin-class at the guest door: ' + result.misclassified.join(', ') + ')');
        process.exit(1);
    }
    console.log('AUTHORITY CLASSIFICATION: PASS (' + result.gated.length + ' handler-guarded verbs are admin-class; known family detected)');
}

if (require.main === module) main();

module.exports = { scanGatedTools, checkAuthorityClasses, KNOWN_AUTHORITY };
