#!/usr/bin/env node
/**
 * (round 123) MARKET CLI LIST: the `seller` argument the schema does not declare.
 *
 * `bin/market.js list` sent `seller: callerId()` to `mcp.execute('market_list')`,
 * but `market_list` does not declare `seller` and its handler ignored it, so the
 * payload gate refused every CLI listing with E_TOOL_ARGUMENT_UNKNOWN (400).
 * The CLI already passes `context: ctx` with `agentId: callerId()`.
 *
 * PINS:
 *   L1  `bin/market.js list knowledge <title>` exits 0, prints the listing JSON,
 *       and records seller 'cli' (the default CLI identity) from context.agentId
 *   L2  `--agent <id>` sets the seller of record to that id
 *   L3  control: lib/market.js list() uses context.agentId when data.seller is
 *       absent, and an explicit data.seller still wins
 *   L4  the schema stays unchanged: market_list still refuses an undeclared
 *       `seller` argument (the old CLI shape is gone, not the guard)
 *
 * Children run through tests/_child.spawnCollect with a deadline.
 *
 * Run: node tests/market-cli-list.test.js
 */

'use strict';

const path = require('path');
const nodeAssert = require('assert');

const { spawnCollect } = require('./_child');
const SCRATCH = require('./scratch-brain').scratchBrain('r123marketcli-' + process.pid.toString(36));

const ROOT = path.resolve(__dirname, '..');
const BIN = path.join(ROOT, 'bin');

let passed = 0;
let failed = 0;
const failures = [];

async function check(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        failures.push(name + ': ' + (e && e.message ? e.message : e));
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e));
    }
}

function assert(cond, msg) { if (!cond) throw new Error(msg); }

function childEnv(extra = {}) {
    const env = {
        ...process.env,
        VANT_BRAIN: SCRATCH,
        VANT_ALLOW_SCRATCH_BRAIN: '1',
        VANT_GATE_QUIET: '1',
        VANT_BRAIN_QUIET: '1',
        ...extra
    };
    if (!('VANT_API_KEY' in extra)) delete env.VANT_API_KEY;
    if (!('VANT_AUTH_KEY' in extra)) delete env.VANT_AUTH_KEY;
    if (!('VANT_MCP_API_KEY' in extra)) delete env.VANT_MCP_API_KEY;
    return env;
}

async function runCli(argv, opts = {}) {
    try {
        const r = await spawnCollect(process.execPath, [path.join(BIN, 'market.js'), ...argv], {
            cwd: ROOT,
            env: childEnv(opts.env || {}),
            timeoutMs: opts.timeoutMs || 60000,
            label: 'market.js'
        });
        return { code: 0, out: r.stdout, err: r.stderr };
    } catch (e) {
        if (e && e.timedOut) throw new Error('market.js exceeded its deadline');
        return { code: e && e.code, out: (e && e.stdout) || '', err: (e && e.stderr) || '' };
    }
}

/** Pull the JSON object out of stdout (connector load lines may precede it). */
function parseListingJson(out) {
    const start = out.indexOf('{');
    assert(start !== -1, 'no JSON object in stdout: ' + out.slice(-200));
    const end = out.lastIndexOf('}');
    assert(end > start, 'JSON object is not closed in stdout: ' + out.slice(-200));
    try {
        return JSON.parse(out.slice(start, end + 1));
    } catch (e) {
        throw new Error('stdout JSON did not parse: ' + e.message + ' :: ' + out.slice(start, start + 200));
    }
}

async function main() {
    console.log('\n=== market CLI list seller identity (round 123): pins ===\n');

    await check('L1: default CLI listing exits 0 and records seller cli from context', async () => {
        const r = await runCli(['list', 'knowledge', 'r123 cli listing ' + Date.now()]);
        assert(r.code === 0, 'expected rc 0, got ' + r.code + ' err=' + r.err.slice(-300));
        assert(!/does not accept/.test(r.err), 'schema refusal still present: ' + r.err.slice(-300));
        const listing = parseListingJson(r.out);
        nodeAssert.strictEqual(listing.type, 'knowledge');
        nodeAssert.strictEqual(listing.seller, 'cli', 'seller lost: ' + JSON.stringify(listing).slice(0, 200));
    });

    await check('L2: --agent sets the seller of record', async () => {
        const r = await runCli(['list', 'knowledge', 'r123 agent listing ' + Date.now(), '--agent', 'cli-agent-r123']);
        assert(r.code === 0, 'expected rc 0, got ' + r.code + ' err=' + r.err.slice(-300));
        const listing = parseListingJson(r.out);
        nodeAssert.strictEqual(listing.seller, 'cli-agent-r123',
            'seller did not follow --agent: ' + JSON.stringify(listing).slice(0, 200));
    });

    await check('L3: lib list() falls back to context.agentId; explicit data.seller still wins', async () => {
        const market = require(path.join(ROOT, 'lib', 'market'));
        const sb = require(path.join(ROOT, 'lib', 'sandbox')).defaultSandbox;
        sb.setCapabilities({ canRead: true, canWrite: true, canTrade: true });
        const own = await market.list('knowledge', { title: 'r123 lib own ' + Date.now() },
            { agentId: 'r123-context-owner', consentGiven: true });
        assert(!own.error, 'lib list refused: ' + JSON.stringify(own).slice(0, 200));
        nodeAssert.strictEqual(own.seller, 'r123-context-owner');

        const explicit = await market.list('knowledge', { title: 'r123 lib explicit ' + Date.now(), seller: 'r123-explicit' },
            { agentId: 'r123-context-other', consentGiven: true });
        assert(!explicit.error, 'lib list explicit refused: ' + JSON.stringify(explicit).slice(0, 200));
        nodeAssert.strictEqual(explicit.seller, 'r123-explicit');
    });

    await check('L4: market_list schema still refuses an undeclared seller argument', async () => {
        const mcp = require(path.join(ROOT, 'lib', 'mcp'));
        let code = null, threw = null;
        try {
            const r = await mcp.execute('market_list', {
                type: 'knowledge',
                title: 'r123 schema pin ' + Date.now(),
                seller: 'r123-should-refuse',
                context: { agentId: 'r123-should-refuse', consentGiven: true }
            });
            if (r && r.code) code = r.code;
            if (r && r.error) threw = r.error;
        } catch (e) {
            code = e && e.code;
            threw = e && e.message;
        }
        nodeAssert.strictEqual(code, 'E_TOOL_ARGUMENT_UNKNOWN',
            'expected E_TOOL_ARGUMENT_UNKNOWN, got ' + JSON.stringify({ code, threw }));
        assert(/does not accept "seller"/.test(String(threw || '')), 'reason lost: ' + threw);
    });

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
        process.exitCode = 1;
    }
}

main().catch((e) => {
    console.error('market-cli-list crashed: ' + (e && e.stack ? e.stack : e));
    process.exit(1);
});
