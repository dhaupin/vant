#!/usr/bin/env node
/**
 * Operator seat capability tokens (vopcap_): short-lived, tool-scoped pod
 * credentials for the dashboard admin seat. They are NOT guest identities.
 *
 * Pins:
 *   P1 fixed allowlist exactness (admin dashboard tools + narrow relay/work tools)
 *   P2 issue/verify roundtrip + hash-at-rest + raw token shown once
 *   P3 TTL default/cap: >24h and malformed specs fail closed
 *   P4 wrong/expired/revoked tokens fail closed
 *   P5 CLI `vant guest seat` mints a valid vopcap_ token
 *   D1-D6 live door: requireKey accepts the seat, guest_list/guest_issue work,
 *           non-allowlisted tools and vant_call pivot are 403 E_OPERATOR_TOOL_DENIED,
 *           invalid seat token is 401, ordinary guest still gets E_GUEST_ADMIN
 *   D3f     operator-seat storage reads are confined to models/ (outside paths
 *           such as package.json, lib/*, ../, /etc/passwd refuse 400 VAF_PATH_BLOCKED)
 *   D7      every storage/tmp tool is operator-only at the door: guest tokens
 *           refuse 403 E_GUEST_ADMIN (including vant_call pivots), while the
 *           operator seat keeps its four storage/tmp reads and reviewed tmp
 *           handoff writes (put/delete/clear)
 *   D7b     a guest token with an explicit tool allowlist cannot widen access
 *           to storage/tmp tools; the allowlist still narrows other tools
 *   D7c     the operator seat can use reviewed tmp handoff writes in an
 *           isolated tmp root and redeem a pairing voucher
 *
 * Run: node tests/operator-seat-capability.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const BRAIN = require('./scratch-brain').scratchBrain('opseat-' + process.pid);
const operatorSeat = require(path.join(ROOT, 'lib', 'operator-seat.js'));

let passed = 0, failed = 0;
const failures = [];
async function check(name, fn) {
    try { await fn(); passed++; console.log('  ✓ ' + name); }
    catch (e) {
        failed++;
        const msg = name + ': ' + (e && e.message ? e.message : e);
        failures.push(msg);
        console.log('  ✗ ' + msg.split('\n')[0]);
    }
}

function waitForPort(child, timeoutMs = 20000) {
    return new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('door did not start')), timeoutMs);
        const onData = (d) => {
            const m = /Server on 127\.0\.0\.1:(\d+)/.exec(String(d));
            if (m) { clearTimeout(t); resolve(parseInt(m[1], 10)); }
        };
        child.stdout.on('data', onData);
        child.stderr.on('data', onData);
    });
}

async function withDoor(fn) {
    const script = `
        const P = ${JSON.stringify(path.join(ROOT, 'lib'))} + '/';
        const operatorSeat = require(P + 'operator-seat');
        const guests = require(P + 'guests');
        const sudo = require(P + 'sudo');
        // Boot creates the operator sudo task (read/write); mirror that in the
        // isolated child so tmp checks match a booted pod.
        if (!sudo.getTask('default')) sudo.createTask('default', ['read', 'write']);
        const mcp = require(P + 'mcp');
        const seat = operatorSeat.issue('door-seat', { expires: '1h' });
        const guest = guests.issue('door-guest', { role: 'human' });
        const allowGuest = guests.issue('door-allow', {
            role: 'agent',
            tools: [
                'vant_storage_read', 'vant_storage_list',
                'vant_tmp_get', 'vant_tmp_put', 'vant_tmp_list',
                'vant_tmp_delete', 'vant_tmp_clear', 'vant_call'
            ]
        });
        mcp.start({ port: 0 }).then(({ port }) => {
            console.log('Server on 127.0.0.1:' + port);
            process.on('message', async (msg) => {
                if (!msg) return;
                if (msg.type === 'tokens') {
                    process.send({ type: 'tokens', seat: seat.token, guest: guest.token, allowGuest: allowGuest.token });
                    return;
                }
                if (msg.type === 'get') {
                    try {
                        const headers = {};
                        if (msg.token) headers.authorization = 'Bearer ' + msg.token;
                        const res = await fetch('http://127.0.0.1:' + port + msg.path, { headers });
                        process.send({ type: 'result', id: msg.id, status: res.status, body: await res.text() });
                    } catch (e) { process.send({ type: 'result', id: msg.id, error: e.message }); }
                    return;
                }
                if (msg.type !== 'call') return;
                try {
                    const headers = { 'content-type': 'application/json' };
                    if (msg.token) headers.authorization = 'Bearer ' + msg.token;
                    const res = await fetch('http://127.0.0.1:' + port + '/mcp/exec', {
                        method: 'POST', headers,
                        body: JSON.stringify({ tool: msg.tool, args: msg.args || {} })
                    });
                    process.send({ type: 'result', id: msg.id, status: res.status, body: await res.text() });
                } catch (e) { process.send({ type: 'result', id: msg.id, error: e.message }); }
            });
        }).catch((e) => { console.error(e); process.exit(1); });
    `;
    const child = spawn(process.execPath, ['-e', script], {
        env: {
            ...process.env,
            VANT_GATE_QUIET: '1',
            VANT_BRAIN: BRAIN,
            VANT_ALLOW_SCRATCH_BRAIN: '1',
            VANT_MCP_REQUIRE_KEY: 'true',
            VANT_TOOL_TIER: 'all',
            VANT_TMP_ROOT: path.join(ROOT, 'models', 'private', BRAIN, 'tmp-root'),
        },
        cwd: ROOT,
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    try {
        await waitForPort(child);
        const tokens = await new Promise((resolve, reject) => {
            const t = setTimeout(() => reject(new Error('token handshake timeout')), 10000);
            const onMsg = (m) => {
                if (m && m.type === 'tokens') { clearTimeout(t); child.off('message', onMsg); resolve(m); }
            };
            child.on('message', onMsg);
            child.send({ type: 'tokens' });
        });
        const call = (token, tool, args) => new Promise((resolve, reject) => {
            const id = Math.random();
            const t = setTimeout(() => reject(new Error('call timeout')), 20000);
            const onMsg = (m) => {
                if (m && m.type === 'result' && m.id === id) {
                    clearTimeout(t);
                    child.off('message', onMsg);
                    resolve({ status: m.status, body: m.body || '', error: m.error });
                }
            };
            child.on('message', onMsg);
            child.send({ type: 'call', id, token, tool, args });
        });
        const get = (token, path) => new Promise((resolve, reject) => {
            const id = Math.random();
            const t = setTimeout(() => reject(new Error('get timeout')), 20000);
            const onMsg = (m) => {
                if (m && m.type === 'result' && m.id === id) {
                    clearTimeout(t);
                    child.off('message', onMsg);
                    resolve({ status: m.status, body: m.body || '', error: m.error });
                }
            };
            child.on('message', onMsg);
            child.send({ type: 'get', id, token, path });
        });
        return await fn(call, tokens, get);
    } finally {
        child.kill();
        try { require('./scratch-brain').reapScratchBrain(BRAIN); } catch (e) { /* best effort */ }
    }
}

(async () => {
    console.log('\nOperator seat capability tokens\n');

    await check('P1 fixed allowlist is exact', () => {
        const expected = [
            'guest_issue', 'guest_list', 'guest_revoke',
            'pairing_voucher_generate', 'pairing_voucher_redeem', 'security_pipeline_report',
            'context_heartbeat', 'context_inspect', 'context_layers', 'vant_get_islands',
            'vant_remote_listProviders', 'vant_connector_list',
            'vant_storage_list', 'vant_storage_read', 'vant_tmp_list', 'vant_tmp_get',
            'vant_tmp_put', 'vant_tmp_delete', 'vant_tmp_clear',
            'vant_config_get', 'brain_current', 'brain_write', 'brain_corpus',
            'brain_read', 'brain_list', 'brain_load', 'brain_save', 'brain_remove',
            'vant_brain_backup', 'vant_brain_backups', 'vant_brain_restore',
            'vant_brain_handlers', 'vant_brain_clear_handlers',
            'brain_stack', 'brain_state', 'brain_migration_status',
            'brain_geo_brains', 'brain_geo_list', 'brain_geo_load', 'brain_geo_store',
            'brain_evolution_start', 'brain_evolution_status', 'brain_evolution_history',
            'brain_evolution_insight', 'brain_evolution_end',
            'brain_discover', 'brain_link', 'brain_push', 'brain_share',
            'brain_synapses', 'brain_connections', 'brain_attend', 'brain_switch',
            'vant_memory_learn', 'vant_memory_recall', 'vant_memory_query',
            'vant_memory_address', 'vant_memory_state', 'vant_memory_stats', 'vant_memory_clear',
            'vant_search', 'vant_search_hybrid', 'vant_search_hyde', 'vant_search_multiquery',
            'vant_embed', 'vant_embed_similarity', 'vant_rerank',
            'vant_search_semantic', 'vant_geometry_recall', 'vant_geometry_knows', 'vant_memory_locate',
            'relay_ride', 'work_assign', 'agent_list',
            'vant_list_branches', 'vant_branch_is_dirty', 'vant_branch_changed_brains', 'vant_sync_status',
            'agent_spawn', 'agent_kill', 'agent_proto_list', 'agent_proto_load',
            'msg_send', 'msg_list',
            'forum_status', 'forum_list', 'forum_publish',
            'forum_vote', 'forum_castVote', 'forum_decisions', 'forum_message', 'forum_enter', 'forum_thread_links',
            'carrier_lane_list', 'carrier_encode',
            'traveler_list', 'traveler_status', 'traveler_audit', 'traveler_stamp',
            'traveler_hop', 'traveler_carry',
            'market_list', 'market_bid', 'market_search', 'market_trade', 'market_stats',
            'market_get', 'market_getTrade', 'market_getBids', 'market_cancelTrade',
            'market_skill_list', 'market_skill_buy', 'market_skill_deliver',
            'market_skill_settle', 'market_skill_status', 'market_skill_sweep', 'market_skill_gate',
            'escrow_create', 'escrow_canSpend', 'escrow_hold', 'escrow_release', 'escrow_status',
            'escrow_setWorkspaceBudget', 'escrow_getWorkspacePool', 'escrow_listWorkspacePools',
            'escrow_setWorkspaceMemberLimit', 'escrow_workspaceCanSpend', 'escrow_workspaceRecordSpend',
            'teams_listOrgs', 'teams_listDepts', 'teams_listTeams',
            'teams_listRoles', 'teams_listAssignments',
            'teams_createOrg', 'teams_createDept', 'teams_createTeam', 'teams_createRole',
            'teams_assign', 'teams_hasPermission',
            'consensus_list', 'consensus_get', 'consensus_tally', 'consensus_create', 'consensus_vote',
            'nodes_list', 'agora_nodes', 'agora_sync_status',
            'agora_pull', 'agora_push', 'agora_vote',
            'vant_audit_list', 'vant_audit_log',
            'governance_stats', 'governance_history',
            'era_current', 'era_list', 'era_trace', 'era_start', 'era_close',
            'vant_succession_info',
            'trust_leaderboard', 'trust_getScore', 'trust_can', 'lineage_stats', 'lineage_trace',
            'cron_list', 'cron_schedule', 'cron_cancel', 'cron_run',
            'stream_stats', 'stream_list', 'stream_info', 'stream_peek',
            'stream_create', 'stream_enqueue', 'stream_poll', 'stream_lease',
            'stream_complete', 'stream_fail', 'stream_release', 'stream_delete', 'stream_watch',
            'vant_citations_list', 'vant_citations_format', 'vant_resolution_list',
            'vant_sandbox_status', 'vant_framework_status',
            'vant_sudo_getLayerStatus', 'vant_sudo_getScopes', 'vant_sudo_listTasks',
            'vant_sudo_getTask', 'vant_sudo_can',
            'vant_habitat_status', 'vant_habitat_listWorkspaces',
            'vant_habitat_getBoundaries', 'vant_habitat_can',
            'vant_boot_status', 'vant_universe_status', 'world_status',
            'vant_vaf_status', 'qos_status', 'rules_list', 'rules_evaluate',
            'compute_status', 'compute_list',
            'object_list', 'object_get', 'object_define', 'object_attach',
            'object_detach', 'object_delete',
            'resolution_status', 'settlements_list', 'vant_habitat_agentContext',
            'vant_habitat_getUserRoles', 'vant_habitat_verifyToken', 'vant_habitat_check',
            'vant_sudo_suggest',
            'trust_record', 'trust_setRequired', 'lineage_record',
            'governance_decide', 'governance_isAllowed',
            'vant_citations_add', 'vant_resolution_track', 'teams_getOrg',
            'agent_get', 'nature_status', 'nature_flick', 'leisure_status',
            'leisure_autoPursue', 'tempo_status', 'tempo_receipts', 'consciousness_status'
        ].sort();
        assert.deepStrictEqual(operatorSeat.OPERATOR_TOOLS.slice().sort(), expected);
        // Authority verbs are never seat-allowed: a seat token must not mint a
        // `vant_` habitat bearer that bypasses the allowlist or widen sudo.
        for (const t of [
            'vant_habitat_createWorkspace', 'vant_habitat_setWorkspace',
            'vant_habitat_addRole', 'vant_habitat_setPolicy',
            'vant_habitat_mintToken', 'vant_habitat_revokeToken',
            'vant_sudo_createTask', 'vant_sudo_grant',
            'vant_sudo_revoke', 'vant_sudo_escalate'
        ]) {
            assert.ok(!operatorSeat.OPERATOR_TOOLS.includes(t), t + ' must not be in OPERATOR_TOOLS');
        }
    });

    await check('P2 issue/verify roundtrip, hash at rest, raw token not in ledger', () => {
        const out = operatorSeat.issue('seat-pure', { brain: BRAIN });
        assert.ok(/^vopcap_[a-f0-9]{18}_[a-f0-9]{64}$/.test(out.token), 'bad token shape: ' + out.token.slice(0, 20));
        const verified = operatorSeat.verify(out.token, { brain: BRAIN });
        assert.ok(verified && verified.isOperatorSeat === true, 'issued token did not verify');
        assert.strictEqual(verified.seat.name, 'seat-pure');
        assert.ok(!('tokenHash' in verified.seat), 'public projection leaked tokenHash');
        const ledger = fs.readFileSync(operatorSeat._ledgerPath(BRAIN), 'utf8');
        assert.ok(!ledger.includes(out.token), 'raw token was stored in the ledger');
        assert.ok(ledger.includes('"tokenHash"'), 'ledger does not record a hash');
        const listed = operatorSeat.list({ brain: BRAIN });
        assert.ok(listed.some(s => s.id === out.seat.id), 'list missed issued seat');
        assert.ok(listed.every(s => !('tokenHash' in s)), 'list leaked tokenHash');
    });

    await check('P3 TTL default 1h, 24h allowed, >24h and malformed specs refused', () => {
        const before = Date.now();
        const def = operatorSeat.issue('seat-default-ttl', { brain: BRAIN });
        assert.ok(def.seat.expiresAt >= before + operatorSeat.DEFAULT_TTL_MS - 1000, 'default TTL is not 1h');
        const day = operatorSeat.issue('seat-day-ttl', { brain: BRAIN, expires: '24h' });
        assert.ok(day.seat.expiresAt > Date.now(), '24h seat was not accepted');
        assert.throws(() => operatorSeat.issue('seat-too-long', { brain: BRAIN, expires: '25h' }), /capped at 24h/i);
        assert.throws(() => operatorSeat.issue('seat-bad-ttl', { brain: BRAIN, expires: 'banana' }), /expires takes/i);
        assert.throws(() => operatorSeat.issue('', { brain: BRAIN }), /needs a name/i);
    });

    await check('P4 wrong, expired, and revoked tokens fail closed', () => {
        const out = operatorSeat.issue('seat-lifecycle', { brain: BRAIN, expires: '1h' });
        const wrong = out.token.slice(0, -2) + (out.token.endsWith('aa') ? 'bb' : 'aa');
        assert.strictEqual(operatorSeat.verify(wrong, { brain: BRAIN }), null, 'wrong secret verified');
        assert.strictEqual(operatorSeat.verify('vguest_' + 'a'.repeat(18) + '_' + 'b'.repeat(64), { brain: BRAIN }), null, 'guest-shaped token verified as seat');
        const ledgerPath = operatorSeat._ledgerPath(BRAIN);
        const data = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
        const row = data.seats.find(s => s.id === out.seat.id);
        assert.ok(row, 'seat row missing');
        row.expiresAt = Date.now() - 1000;
        fs.writeFileSync(ledgerPath, JSON.stringify(data, null, 2));
        assert.strictEqual(operatorSeat.verify(out.token, { brain: BRAIN }), null, 'expired seat verified');
        const second = operatorSeat.issue('seat-revoke', { brain: BRAIN });
        assert.strictEqual(operatorSeat.revoke(second.seat.id, { brain: BRAIN }), true);
        assert.strictEqual(operatorSeat.verify(second.token, { brain: BRAIN }), null, 'revoked seat verified');
    });

    await check('P5 CLI mints a valid vopcap_ token', () => {
        const r = spawnSync(process.execPath, [
            path.join(ROOT, 'bin', 'guest.js'), 'seat', '--name', 'cli-seat', '--expires', '1h', '--brain', BRAIN
        ], {
            cwd: ROOT,
            env: { ...process.env, VANT_BRAIN: BRAIN, VANT_ALLOW_SCRATCH_BRAIN: '1', VANT_BRAIN_QUIET: '1' },
            encoding: 'utf8', timeout: 30000,
        });
        assert.strictEqual(r.status, 0, 'CLI failed: ' + (r.stderr || r.stdout));
        const m = /vopcap_[a-f0-9]{18}_[a-f0-9]{64}/.exec(r.stdout);
        assert.ok(m, 'CLI did not print a vopcap_ token: ' + r.stdout.slice(0, 200));
        const verified = operatorSeat.verify(m[0], { brain: BRAIN });
        assert.ok(verified && verified.seat.name === 'cli-seat', 'CLI token did not verify');
    });

    await withDoor(async (call, tokens, get) => {
        await check('D1 operator seat satisfies requireKey and calls guest_list', async () => {
            const r = await call(tokens.seat, 'guest_list', {});
            const body = JSON.parse(r.body || '{}');
            assert.strictEqual(r.status, 200, 'guest_list status ' + r.status + ': ' + r.body.slice(0, 200));
            assert.ok(body.result && Array.isArray(body.result.guests), 'guest_list result missing: ' + r.body.slice(0, 200));
        });

        await check('D2 operator seat can call guest_issue (admin handler not guest-blocked)', async () => {
            const r = await call(tokens.seat, 'guest_issue', { name: 'seat-issued-guest', role: 'observer' });
            const body = JSON.parse(r.body || '{}');
            assert.strictEqual(r.status, 200, 'guest_issue status ' + r.status + ': ' + r.body.slice(0, 200));
            assert.ok(body.result && typeof body.result.token === 'string', 'guest_issue token missing: ' + r.body.slice(0, 200));
        });

        await check('D3 operator seat can call relay bridge tool brain_current', async () => {
            const r = await call(tokens.seat, 'brain_current', {});
            assert.strictEqual(r.status, 200, 'brain_current status ' + r.status + ': ' + r.body.slice(0, 200));
        });

        await check('D3b operator seat can call dashboard module tools (chat, forum, carriers, budgets)', async () => {
            for (const [tool, args] of [
                ['msg_list', { channel: 'seat-smoke', limit: 1 }],
                ['forum_status', {}],
                ['forum_list', {}],
                ['forum_thread_links', {}],
                ['carrier_lane_list', {}],
                ['escrow_status', {}],
                ['governance_stats', {}],
                ['resolution_status', {}],
                ['settlements_list', {}],
                ['vant_habitat_agentContext', { agentId: 'seat-smoke-agent' }],
                ['vant_habitat_getUserRoles', { workspaceId: 'default', userId: 'seat-smoke-user' }],
            ]) {
                const r = await call(tokens.seat, tool, args);
                assert.strictEqual(r.status, 200, tool + ' status ' + r.status + ': ' + r.body.slice(0, 200));
                const body = JSON.parse(r.body || '{}');
                assert.ok(!/E_OPERATOR_TOOL_DENIED/.test(r.body), tool + ' was denied: ' + r.body.slice(0, 200));
                assert.ok(body && typeof body === 'object', tool + ' returned no object');
            }
        });

        await check('D3c operator seat reads only safe config keys (secrets, relay keys, sections refused)', async () => {
            const safe = await call(tokens.seat, 'vant_config_get', { key: 'server.port' });
            assert.strictEqual(safe.status, 200, 'safe config read status ' + safe.status + ': ' + safe.body.slice(0, 200));
            const body = JSON.parse(safe.body || '{}');
            assert.strictEqual(body.result && body.result.key, 'server.port', 'safe read shape: ' + safe.body.slice(0, 200));
            for (const key of ['relay.gateKey', 'relay.channelKey', 'github.token', 'relay', 'storage.path']) {
                const denied = await call(tokens.seat, 'vant_config_get', { key });
                assert.strictEqual(denied.status, 403, key + ' status ' + denied.status + ': ' + denied.body.slice(0, 200));
                assert.ok(/E_OPERATOR_TOOL_DENIED/.test(denied.body), key + ' was not denied: ' + denied.body.slice(0, 200));
            }
            const pivot = await call(tokens.seat, 'vant_call', { name: 'vant_config_get', args: { key: 'relay.gateKey' } });
            assert.strictEqual(pivot.status, 403, 'config read pivot status ' + pivot.status + ': ' + pivot.body.slice(0, 200));
            assert.ok(/E_OPERATOR_TOOL_DENIED/.test(pivot.body), 'config read pivot was not denied: ' + pivot.body.slice(0, 200));
        });

        await check('D3d operator seat can call the new read-only dashboard tools', async () => {
            for (const tool of [
                'trust_leaderboard', 'lineage_stats', 'cron_list', 'stream_stats',
                'vant_citations_list', 'vant_resolution_list', 'vant_sandbox_status',
                'vant_framework_status', 'vant_sudo_getLayerStatus', 'vant_sudo_getScopes',
                'vant_sudo_listTasks', 'vant_habitat_status', 'vant_habitat_listWorkspaces',
                'vant_boot_status', 'vant_universe_status', 'world_status',
                'vant_vaf_status', 'qos_status', 'rules_list',
                'compute_status', 'compute_list', 'object_list',
            ]) {
                const r = await call(tokens.seat, tool, {});
                assert.notStrictEqual(r.status, 403, tool + ' was denied: ' + r.body.slice(0, 200));
                assert.ok(!/E_OPERATOR_TOOL_DENIED/.test(r.body), tool + ' was denied: ' + r.body.slice(0, 200));
            }
        });

        await check('D3e /tools and /mcp/tools label each tool for the operator seat', async () => {
            const nodePath = require('path');
            const guests = require(nodePath.join(ROOT, 'lib', 'guests'));
            for (const path of ['/tools', '/mcp/tools']) {
                const r = await get(tokens.seat, path);
                assert.strictEqual(r.status, 200, path + ' status ' + r.status + ': ' + r.body.slice(0, 200));
                const parsed = JSON.parse(r.body || '{}');
                const rows = Array.isArray(parsed) ? parsed : parsed.tools;
                assert.ok(Array.isArray(rows), path + ' did not return a tool list');
                const byName = new Map(rows.map((row) => [row.name, row]));
                assert.strictEqual(byName.get('cron_schedule') && byName.get('cron_schedule').allowed, true, path + ' did not mark cron_schedule allowed');
                assert.strictEqual(byName.get('vant_config_set') && byName.get('vant_config_set').allowed, false, path + ' did not mark vant_config_set refused');
                for (const [name, cls] of [
                    ['brain_read', 'read'],
                    ['brain_stack', 'write'],
                    ['vant_brain_handlers', 'write'],
                    ['vant_brain_backups', 'write'],
                    ['vant_memory_recall', 'write'],
                    ['vant_search', 'read'],
                    ['vant_search_semantic', 'write']
                ]) {
                    const row = byName.get(name);
                    assert.ok(row, path + ' missing ' + name);
                    assert.strictEqual(row.guestClass, cls, path + ' ' + name + ' guestClass ' + row.guestClass + ' != ' + cls);
                }
                for (const row of rows) {
                    assert.strictEqual(row.guestClass, guests.classifyTool(row.name), path + ' guestClass drift for ' + row.name);
                }
            }
        });

        await check('D3f operator-seat storage reads are confined to models/', async () => {
            for (const [tool, args] of [
                ['vant_storage_read', { path: 'package.json' }],
                ['vant_storage_read', { path: 'lib/mcp.js' }],
                ['vant_storage_read', { path: '../package.json' }],
                ['vant_storage_read', { path: '/etc/passwd' }],
                ['vant_storage_list', { dir: 'lib/*' }],
                ['vant_storage_list', { dir: '*' }],
            ]) {
                const r = await call(tokens.seat, tool, args);
                assert.strictEqual(r.status, 400, tool + ' ' + JSON.stringify(args) + ' status ' + r.status + ': ' + r.body.slice(0, 200));
                assert.ok(/VAF_PATH_BLOCKED|Path blocked/.test(r.body), tool + ' ' + JSON.stringify(args) + ' was not path-blocked: ' + r.body.slice(0, 200));
            }
            const list = await call(tokens.seat, 'vant_storage_list', { dir: 'models/public/*' });
            assert.strictEqual(list.status, 200, 'models/public/* list status ' + list.status + ': ' + list.body.slice(0, 200));
            const read = await call(tokens.seat, 'vant_storage_read', { path: 'models/public/vant/identity.md' });
            assert.strictEqual(read.status, 200, 'models/public/vant/identity.md read status ' + read.status + ': ' + read.body.slice(0, 200));
        });

        await check('D4 non-allowlisted tools and vant_call pivot are refused 403', async () => {
            const direct = await call(tokens.seat, 'vant_config_set', { key: 'x', value: 'y' });
            assert.strictEqual(direct.status, 403, 'vant_config_set status ' + direct.status + ': ' + direct.body.slice(0, 200));
            assert.ok(/E_OPERATOR_TOOL_DENIED/.test(direct.body), 'missing E_OPERATOR_TOOL_DENIED: ' + direct.body.slice(0, 200));
            const pivot = await call(tokens.seat, 'vant_call', { name: 'vant_config_set', args: { key: 'x', value: 'y' } });
            assert.strictEqual(pivot.status, 403, 'vant_call pivot status ' + pivot.status + ': ' + pivot.body.slice(0, 200));
            assert.ok(/E_OPERATOR_TOOL_DENIED/.test(pivot.body), 'pivot missing E_OPERATOR_TOOL_DENIED: ' + pivot.body.slice(0, 200));
            const sudo = await call(tokens.seat, 'sudo_grant', { agentId: 'x', capability: 'canExec' });
            assert.strictEqual(sudo.status, 403, 'sudo_grant status ' + sudo.status + ': ' + sudo.body.slice(0, 200));
        });

        await check('D5 invalid operator seat token is refused 401 even with requireKey on', async () => {
            const fake = 'vopcap_' + 'a'.repeat(18) + '_' + 'b'.repeat(64);
            const r = await call(fake, 'guest_list', {});
            assert.strictEqual(r.status, 401, 'bad seat status ' + r.status + ': ' + r.body.slice(0, 200));
            assert.ok(/operator seat token/i.test(r.body), '401 does not name operator seat token: ' + r.body.slice(0, 200));
        });

        await check('D6 ordinary guest still cannot manage guests', async () => {
            const r = await call(tokens.guest, 'guest_list', {});
            assert.strictEqual(r.status, 403, 'guest_list status ' + r.status + ': ' + r.body.slice(0, 200));
            assert.ok(/E_GUEST_ADMIN/.test(r.body), 'missing E_GUEST_ADMIN: ' + r.body.slice(0, 200));
        });

        await check('D7 all storage and tmp tools are operator-only at the door', async () => {
            const guests = require(require('path').join(ROOT, 'lib', 'guests'));
            const tools = [
                'vant_storage_read', 'vant_storage_write', 'vant_storage_list',
                'vant_storage_exists', 'vant_storage_listRecursive', 'vant_storage_rm',
                'vant_storage_cp', 'vant_storage_mkdir',
                'vant_tmp_put', 'vant_tmp_get', 'vant_tmp_list',
                'vant_tmp_delete', 'vant_tmp_clear',
                'vant_tmp_cacheSet', 'vant_tmp_cacheGet', 'vant_tmp_cacheClear',
            ];
            for (const tool of tools) {
                assert.strictEqual(guests.classifyTool(tool), 'admin', tool + ' was not classified admin');
                const r = await call(tokens.guest, tool, {});
                assert.strictEqual(r.status, 403, 'guest ' + tool + ' status ' + r.status + ': ' + r.body.slice(0, 200));
                assert.ok(/E_GUEST_ADMIN/.test(r.body), 'guest ' + tool + ' missing E_GUEST_ADMIN: ' + r.body.slice(0, 200));
                assert.ok(/operator seat/.test(r.body), 'guest ' + tool + ' refusal does not name the operator seat: ' + r.body.slice(0, 200));
                assert.ok(!/guest management/.test(r.body), 'guest ' + tool + ' still says guest management: ' + r.body.slice(0, 200));
            }
            for (const [pivot, name, args] of [
                ['vant_call', 'vant_storage_read', { path: 'models/public/vant/identity.md' }],
                ['vant_call', 'vant_tmp_get', { space: 'shared', name: 'x' }],
            ]) {
                const r = await call(tokens.guest, pivot, { name, args });
                assert.strictEqual(r.status, 403, 'guest pivot ' + name + ' status ' + r.status + ': ' + r.body.slice(0, 200));
                assert.ok(/E_GUEST_ADMIN/.test(r.body), 'guest pivot ' + name + ' missing E_GUEST_ADMIN: ' + r.body.slice(0, 200));
                assert.ok(/operator seat/.test(r.body), 'guest pivot ' + name + ' refusal does not name the operator seat: ' + r.body.slice(0, 200));
            }
            const control = await call(tokens.guest, 'brain_read', { name: 'identity' });
            assert.notStrictEqual(control.status, 403, 'guest read control was refused: ' + control.body.slice(0, 200));
        });

        await check('D7b a guest allowlist cannot widen storage/tmp access', async () => {
            const allowToken = tokens.allowGuest;
            assert.ok(allowToken, 'allowlisted guest token missing');
            for (const [tool, args] of [
                ['vant_storage_read', { path: 'models/public/vant/identity.md' }],
                ['vant_storage_list', { dir: 'models/public/*' }],
                ['vant_tmp_get', { space: 'shared', name: 'x' }],
                ['vant_tmp_put', { space: 'shared', name: 'x', content: 'x' }],
                ['vant_tmp_list', { space: 'shared' }],
                ['vant_tmp_delete', { space: 'shared', name: 'x' }],
                ['vant_tmp_clear', { space: 'shared' }],
            ]) {
                const r = await call(allowToken, tool, args);
                assert.strictEqual(r.status, 403, 'allowlisted guest ' + tool + ' status ' + r.status + ': ' + r.body.slice(0, 200));
                assert.ok(/E_GUEST_ADMIN/.test(r.body), 'allowlisted guest ' + tool + ' missing E_GUEST_ADMIN: ' + r.body.slice(0, 200));
                assert.ok(/operator seat/.test(r.body), 'allowlisted guest ' + tool + ' refusal does not name the operator seat: ' + r.body.slice(0, 200));
            }
            const pivot = await call(allowToken, 'vant_call', {
                name: 'vant_storage_read',
                args: { path: 'models/public/vant/identity.md' }
            });
            assert.strictEqual(pivot.status, 403, 'allowlisted pivot status ' + pivot.status + ': ' + pivot.body.slice(0, 200));
            assert.ok(/E_GUEST_ADMIN/.test(pivot.body), 'allowlisted pivot missing E_GUEST_ADMIN: ' + pivot.body.slice(0, 200));
            const narrowed = await call(allowToken, 'brain_read', { name: 'identity' });
            assert.strictEqual(narrowed.status, 403, 'allowlist did not narrow brain_read: ' + narrowed.body.slice(0, 200));
            assert.ok(/E_GUEST_POLICY/.test(narrowed.body), 'allowlist narrowing missing E_GUEST_POLICY: ' + narrowed.body.slice(0, 200));
        });

        await check('D7c operator seat can use reviewed tmp handoff writes and pairing redeem', async () => {
            const file = { space: 'shared', name: 'opseat-handoff.txt' };
            const put = await call(tokens.seat, 'vant_tmp_put', { ...file, content: 'seat handoff' });
            assert.strictEqual(put.status, 200, 'tmp put status ' + put.status + ': ' + put.body.slice(0, 200));
            const listed = await call(tokens.seat, 'vant_tmp_list', { space: 'shared' });
            assert.strictEqual(listed.status, 200, 'tmp list status ' + listed.status + ': ' + listed.body.slice(0, 200));
            assert.ok(listed.body.includes('opseat-handoff.txt'), 'tmp list missed the put file: ' + listed.body.slice(0, 200));
            const got = await call(tokens.seat, 'vant_tmp_get', file);
            assert.strictEqual(got.status, 200, 'tmp get status ' + got.status + ': ' + got.body.slice(0, 200));
            assert.ok(got.body.includes('seat handoff'), 'tmp get missed the content: ' + got.body.slice(0, 200));
            const del = await call(tokens.seat, 'vant_tmp_delete', file);
            assert.strictEqual(del.status, 200, 'tmp delete status ' + del.status + ': ' + del.body.slice(0, 200));
            const clear = await call(tokens.seat, 'vant_tmp_clear', { space: 'shared' });
            assert.strictEqual(clear.status, 200, 'tmp clear status ' + clear.status + ': ' + clear.body.slice(0, 200));

            const gen = await call(tokens.seat, 'pairing_voucher_generate', {});
            assert.strictEqual(gen.status, 200, 'voucher generate status ' + gen.status + ': ' + gen.body.slice(0, 200));
            const genBody = JSON.parse(gen.body || '{}');
            const code = genBody.result && genBody.result.code;
            assert.ok(/^vhpair-/.test(code || ''), 'voucher code missing: ' + gen.body.slice(0, 200));
            const redeemed = await call(tokens.seat, 'pairing_voucher_redeem', { code });
            assert.strictEqual(redeemed.status, 200, 'voucher redeem status ' + redeemed.status + ': ' + redeemed.body.slice(0, 200));
            const redBody = JSON.parse(redeemed.body || '{}');
            assert.ok(redBody.result && redBody.result.ok === true && /^vguest_/.test(redBody.result.token || ''),
                'voucher redeem result missing: ' + redeemed.body.slice(0, 200));
        });
    });

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})();
