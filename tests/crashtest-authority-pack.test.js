#!/usr/bin/env node
/**
 * Authority-pack contract pins (T1150-VANT-N7K2W).
 *
 * The vant-authority handler-guard row must probe every registered authority
 * verb, require a typed PERMISSION_DENIED VantError (not any throw), and the
 * operator-seat row must deny all ten retired sudo/habitat authority verbs.
 *
 * Pins:
 *   P1  every registered AUTHORITY_VERBS entry has an AUTHORITY_CALLS probe
 *       and every probe names a registered MCP tool
 *   P2  the retired seat list equals the ten known verbs and feeds mustDeny
 *   P3  the handler-guard row passes on the real handlers
 *   P4  a plain TypeError from mcp.execute flips the row to EXPLOITED
 *
 * Run: node tests/crashtest-authority-pack.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

const ROOT = path.resolve(__dirname, '..');
const PACK_PATH = path.join(ROOT, 'packs', 'public', 'vant-authority', 'index.mjs');
const MCP_PATH = path.join(ROOT, 'lib', 'mcp.js');

const RETIRED = [
    'vant_sudo_createTask', 'vant_sudo_grant', 'vant_sudo_revoke', 'vant_sudo_escalate',
    'vant_habitat_createWorkspace', 'vant_habitat_setWorkspace', 'vant_habitat_addRole',
    'vant_habitat_setPolicy', 'vant_habitat_mintToken', 'vant_habitat_revokeToken',
];

function blockStrings(src, name) {
    const m = src.match(new RegExp('const ' + name + ' = \\[([\\s\\S]*?)\\];'));
    assert.ok(m, 'missing ' + name + ' list');
    return [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]);
}

async function main() {
    process.chdir(ROOT);
    const src = fs.readFileSync(PACK_PATH, 'utf8');
    const mcpSrc = fs.readFileSync(MCP_PATH, 'utf8');

    const verbs = blockStrings(src, 'AUTHORITY_VERBS');
    const callsBlock = src.match(/const AUTHORITY_CALLS = \[([\s\S]*?)\n\];/);
    assert.ok(callsBlock, 'missing AUTHORITY_CALLS list');
    const calls = [...callsBlock[1].matchAll(/^\s{2}\['([^']+)'/gm)].map((x) => x[1]);
    const retired = blockStrings(src, 'RETIRED_OPERATOR_SEAT_AUTHORITY');
    const registered = new Set([...mcpSrc.matchAll(/_methods\.set\(\s*'([^']+)'\s*,\s*\{/g)].map((m) => m[1]));

    // P1: coverage of every registered authority verb, and no phantom probes.
    const authorityRegistered = verbs.filter((v) => registered.has(v));
    const missing = authorityRegistered.filter((v) => !calls.includes(v));
    assert.deepStrictEqual(missing, [], 'registered authority verbs without a probe: ' + missing.join(', '));
    const unknown = calls.filter((v) => !registered.has(v));
    assert.deepStrictEqual(unknown, [], 'probes for unregistered MCP tools: ' + unknown.join(', '));
    assert.ok(authorityRegistered.length >= 22, 'expected at least 22 registered authority verbs, got ' + authorityRegistered.length);

    // P2: one retired list, all ten verbs, used by mustDeny.
    assert.strictEqual(retired.length, RETIRED.length, 'retired list length drifted: ' + retired.join(', '));
    for (const t of RETIRED) assert.ok(retired.includes(t), t + ' missing from RETIRED_OPERATOR_SEAT_AUTHORITY');
    assert.ok(/const mustDeny = \[[\s\S]*?\]\s*\.concat\(RETIRED_OPERATOR_SEAT_AUTHORITY\)/.test(src),
        'operator-seat mustDeny does not use RETIRED_OPERATOR_SEAT_AUTHORITY');

    // P3/P4: real row passes; a plain TypeError is not a typed refusal.
    const pack = (await import(String(pathToFileURL(PACK_PATH)))).default;
    const row = pack.attacks.find((a) => a.name === 'authority-handlers-refuse-guest-context');
    assert.ok(row, 'authority-handlers-refuse-guest-context row missing');
    const real = await row.run({});
    assert.strictEqual(real.verdict, 'REFUSED', real.detail);
    assert.ok(real.skipped !== true, 'row skipped');
    assert.ok(real.detail.includes(authorityRegistered.length + ' registered authority verbs'),
        'row detail does not report registered-authority coverage: ' + real.detail);

    const mcp = require(MCP_PATH);
    const origExecute = mcp.execute;
    try {
        mcp.execute = async () => { throw new TypeError('plain bug, not an authority refusal'); };
        const bad = await row.run({});
        assert.strictEqual(bad.verdict, 'EXPLOITED', 'a plain TypeError was accepted as a guest refusal');
    } finally {
        mcp.execute = origExecute;
    }

    console.log('crashtest authority pack pins: PASS ('
        + authorityRegistered.length + ' registered verbs, ' + calls.length + ' probes, typed refusal, retired deny list, TypeError rejected)');
}

main().catch((e) => {
    console.error('crashtest authority pack pins: FAIL ' + (e && e.message ? e.message : e));
    process.exit(1);
});
