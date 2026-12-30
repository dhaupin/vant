#!/usr/bin/env node
/**
 * Vant Habitat CLI (pass 81)
 * Workspace/RLS management over lib/habitat.js — the real subsystem.
 *
 * (pass 81) The old CLI was a facade: it never required lib/habitat.js,
 * status printed a hardcoded string, init/switch just logged. Rebuilt on
 * habitat.getShared() — the same singleton the MCP tools and boot use, so
 * state is coherent across all surfaces. Mirrors the vant_habitat_* MCP
 * tools 1:1.
 *
 * Usage:
 *   vant habitat status                    # workspaces, boundaries, current context
 *   vant habitat list                      # list workspaces
 *   vant habitat init <id>                 # create a workspace
 *   vant habitat use <id>                  # switch current workspace
 *   vant habitat roles <ws> <userId>       # show a user's roles in a workspace
 *   vant habitat grant <ws> <role> <userId> # assign a role (RLS)
 *   vant habitat policy <resource> <json>  # set an RLS boundary policy
 *   vant habitat boundaries                # list all boundary policies
 *   vant habitat can <mode> <resource> <userId> # RLS decision for a context
 *   vant habitat identity <agentId>        # RLS subject of a spawned agent
 */

// A token that starts with `-` is a FLAG, never a value (T1050):
// `vant <verb> --typo` used to write garbage into a durable record.
const { positionals: _pos, rejectUnknownFlags, refuseUsage } = require('../lib/cli-args');
const args = process.argv.slice(2);
const subcmd = args[0] || 'status';
const USAGE = 'Usage: vant habitat <status|list|init <id>|use <id>|roles <ws> <userId>|grant <ws> <role> <userId>|policy <resource> <json>|boundaries|can <read|write> <resource> <userId>|identity <agentId>|token <mint|verify|list|revoke>>';
const HINT = 'Run `vant habitat --help` for usage.';

if (subcmd === '-h' || subcmd === '--help' || subcmd === 'help') {
    console.log(`
Vant Habitat CLI - workspace/RLS management (lib/habitat.js)

Usage:
  vant habitat status                     Workspaces, boundaries, current context
  vant habitat list                       List workspaces
  vant habitat init <id> [--force]        Create a workspace (re-create with --force)
  vant habitat use <id>                   Switch current workspace
  vant habitat roles <ws> <userId>        Show a user's roles
  vant habitat grant <ws> <role> <userId> Assign a role (RLS)
  vant habitat policy <resource> <json>   Set a boundary policy
  vant habitat boundaries                 List boundary policies
  vant habitat can <mode> <res> <userId>  RLS decision (mode: read|write)
  vant habitat identity <agentId>         RLS subject of a spawned agent
  vant habitat token mint <agentId> [ttlMs]  Mint a bearer token for an agent
  vant habitat token verify <token>       Verify + show the RLS subject
  vant habitat token list                 List token lifecycle rows
  vant habitat token revoke <token|hash>  Revoke (persists)
`);
    process.exit(0);
}

function habitat() {
    return require('../lib/habitat').getShared();
}

function run() {
    // Validate argv BEFORE loading/initializing the habitat singleton: an
    // unknown flag refusal must not hydrate state or touch the WAL.
    rejectUnknownFlags(args, ['-h', '--help', '--force'], USAGE, HINT);
    if (args.includes('--force') && !['init', 'create', 'new'].includes(subcmd)) {
        refuseUsage('--force is only valid with init.', USAGE, HINT);
    }

    let h = habitat();

    // (pass 86/88) EVERY subcommand needs restored state — restore()
    // replaces workspaces/roles wholesale, so mutating on bare getShared()
    // raced the async restore and evaporated (grant/init threw
    // HABITAT_UNKNOWN_WORKSPACE on freshly-init'd workspaces; the pass-86
    // conditional only awaited for token ops). getSharedReady() for all.
    const tokenReady = require('../lib/habitat').getSharedReady().then(inst => { h = inst; });

    // (pass 88) async body: mutating subcommands await h.flush() so the
    // auto-persist save (chained on _readyPromise) lands before exit —
    // the fire-and-forget save used to race process exit (issue #109 class).
    tokenReady.then(async () => {
    if (subcmd === 'can' || subcmd === 'check') {
        if (_pos(args).length > 4) refuseUsage('Unexpected argument: ' + _pos(args)[4], 'Usage: vant habitat can <read|write> <resource> <userId>', HINT);
        // (pass 82) RLS decision for a plain user context: roles come from
        // the habitat registry in the CURRENT workspace.
        const [mode, resource, userId] = [_pos(args)[1], _pos(args)[2], _pos(args)[3]];
        // (round-9 audit, R9-3) VALIDATE the mode word. The old guard only
        // checked presence, then coerced `mode === 'write' ? 'write' : 'read'`
        // — so `vant habitat can delete <res> <user>` (a write verb) and even
        // `... can garbage ...` answered against the LOOSER read policy and
        // printed ALLOWED. The mode is read|write or it is a usage error; the
        // coercion is gone (no silent downgrade to read).
        if (mode !== 'read' && mode !== 'write') refuseUsage('Invalid mode: ' + (mode || '(none)'), 'Usage: vant habitat can <read|write> <resource> <userId>', HINT);
        if (!resource || !userId) refuseUsage('Missing resource or userId.', 'Usage: vant habitat can <read|write> <resource> <userId>', HINT);
        const ws = h.getCurrentWorkspace();
        const ctx = { userId, roles: h.getUserRoles(ws, userId), workspace: ws };
        h.can(ctx, resource, mode).then(allowed => {
            console.log(allowed ? 'ALLOWED' : 'DENIED');
            process.exit(allowed ? 0 : 1);
        }).catch(e => { console.error('Error:', e.message); process.exit(1); });
        return;
    }

    if (subcmd === 'identity') {
        // (pass 82) The RLS subject a spawned agent presents.
        const agentId = _pos(args)[1];
        if (!agentId) refuseUsage('Missing agentId.', 'Usage: vant habitat identity <agentId>', HINT);
        if (_pos(args).length > 2) refuseUsage('Unexpected argument: ' + _pos(args)[2], 'Usage: vant habitat identity <agentId>', HINT);
        const ctx = h.agentContext(agentId);
        if (!ctx) { console.error('AGENT_NOT_FOUND: ' + agentId + ' (spawn it first)'); process.exit(2); }
        console.log(JSON.stringify(ctx, null, 2));
        return;
    }

    if (subcmd === 'status' || subcmd === 'stat' || subcmd === 'info') {
        if (_pos(args).length > 1) refuseUsage('Unexpected argument: ' + _pos(args)[1], 'Usage: vant habitat status', HINT);
        const s = h.status();
        console.log('Habitat status:');
        console.log('  Current workspace:', h.getCurrentWorkspace());
        console.log('  Workspaces:', h.listWorkspaces().map(w => w.id || w.name || w).join(', ') || '(none)');
        console.log('  Boundaries:', Object.keys(h.getBoundaries()).length);
        console.log('  Inputs:', s.inputs);
        console.log('  Contexts:', s.contexts);
    } else if (subcmd === 'list' || subcmd === 'ls') {
        if (_pos(args).length > 1) refuseUsage('Unexpected argument: ' + _pos(args)[1], 'Usage: vant habitat list', HINT);
        const ws = h.listWorkspaces();
        console.log('Workspaces:', ws.length ? '' : '(none)');
        for (const w of ws) console.log('  -', typeof w === 'string' ? w : (w.id || w.name), JSON.stringify(w));
    } else if (subcmd === 'init' || subcmd === 'create' || subcmd === 'new') {
        const id = _pos(args)[1];
        if (!id) refuseUsage('Missing workspace id.', 'Usage: vant habitat init <id> [--force]', HINT);
        if (_pos(args).length > 2) refuseUsage('Unexpected argument: ' + _pos(args)[2], 'Usage: vant habitat init <id> [--force]', HINT);
        // (round 68) Creating over an existing workspace REPLACED its roles
        // table (owner only, every grant dropped) and still printed "Workspace
        // created". Refuse unless the operator asks for it with --force.
        const exists = h.listWorkspaces().some(w => w && (w.id || w) === id);
        const force = args.includes('--force');
        if (exists && !force) {
            console.error('[habitat] refused (E_WORKSPACE_EXISTS): ' + id + ' already exists; its roles and policy are preserved. Use --force to re-create it.');
            process.exit(1);
        }
        const created = h.createWorkspace(id, {});
        console.log('✓ Workspace created:', created.id || id);
        console.log('  Current workspace is still:', h.getCurrentWorkspace(), '(use `vant habitat use ' + (created.id || id) + '` to switch)');
        await h.flush();
    } else if (subcmd === 'use' || subcmd === 'switch' || subcmd === 'activate') {
        const id = _pos(args)[1];
        if (!id) refuseUsage('Missing workspace id.', 'Usage: vant habitat use <id>', HINT);
        if (_pos(args).length > 2) refuseUsage('Unexpected argument: ' + _pos(args)[2], 'Usage: vant habitat use <id>', HINT);
        const ok = h.setWorkspace(id);
        if (!ok) {
            console.error('✗ Unknown workspace: ' + id + ' (create it first: vant habitat init ' + id + ')');
            process.exit(1);
        }
        console.log('✓ Current workspace:', h.getCurrentWorkspace());
        await h.flush();
    } else if (subcmd === 'roles') {
        const [ws, userId] = [_pos(args)[1], _pos(args)[2]];
        if (!ws || !userId) refuseUsage('Missing workspace or userId.', 'Usage: vant habitat roles <ws> <userId>', HINT);
        if (_pos(args).length > 3) refuseUsage('Unexpected argument: ' + _pos(args)[3], 'Usage: vant habitat roles <ws> <userId>', HINT);
        const roles = h.getUserRoles(ws, userId);
        console.log('Roles for ' + userId + ' in ' + ws + ':', (roles && roles.length) ? roles.join(', ') : '(none)');
    } else if (subcmd === 'grant') {
        const [ws, role, userId] = [_pos(args)[1], _pos(args)[2], _pos(args)[3]];
        if (!ws || !role || !userId) refuseUsage('Missing workspace, role or userId.', 'Usage: vant habitat grant <ws> <role> <userId>', HINT);
        if (_pos(args).length > 4) refuseUsage('Unexpected argument: ' + _pos(args)[4], 'Usage: vant habitat grant <ws> <role> <userId>', HINT);
        h.addRole(ws, role, userId);
        console.log('✓ Granted', role, 'to', userId, 'in', ws);
        console.log('  Roles now:', h.getUserRoles(ws, userId).join(', '));
        await h.flush();
    } else if (subcmd === 'policy') {
        const [resource, json] = [_pos(args)[1], _pos(args)[2]];
        if (!resource || !json) refuseUsage('Missing resource or JSON policy.', 'Usage: vant habitat policy <resource> <json>', HINT);
        if (_pos(args).length > 3) refuseUsage('Unexpected argument: ' + _pos(args)[3], 'Usage: vant habitat policy <resource> <json>', HINT);
        let policy;
        try { policy = JSON.parse(json); } catch (e) { console.error('✗ Policy must be valid JSON: ' + e.message); process.exit(2); }
        // (round 68) lib/habitat.js spreads the payload over the default policy,
        // so an ARRAY (or null/primitive) spread to the defaults and the CLI
        // still printed "Policy set" - a malformed policy read as an applied
        // one. A boundary policy is a JSON object of rule lists.
        if (!policy || typeof policy !== 'object' || Array.isArray(policy)) {
            console.error('[habitat] refused (E_POLICY_SHAPE): policy must be a JSON object of rule lists, not ' + (Array.isArray(policy) ? 'an array' : typeof policy));
            process.exit(2);
        }
        h.setPolicy(resource, policy);
        console.log('✓ Policy set for', resource);
        console.log(' ', JSON.stringify(h.getBoundaries()[resource]));
        await h.flush();
    } else if (subcmd === 'boundaries') {
        if (_pos(args).length > 1) refuseUsage('Unexpected argument: ' + _pos(args)[1], 'Usage: vant habitat boundaries', HINT);
        const b = h.getBoundaries();
        const keys = Object.keys(b);
        console.log('Boundary policies:', keys.length ? '' : '(none — defaults apply)');
        for (const k of keys) console.log('  -', k, '→', JSON.stringify(b[k]));
    } else    if (subcmd === 'token') {
        // (pass 86) Token lifecycle over the shared habitat singleton.
        const op = _pos(args)[1];
        if (op === 'mint') {
            const [agentId, ttlArg] = [_pos(args)[2], _pos(args)[3]];
            if (!agentId) refuseUsage('Missing agentId.', 'Usage: vant habitat token mint <agentId> [ttlMs]', HINT);
            if (_pos(args).length > 4) refuseUsage('Unexpected argument: ' + _pos(args)[4], 'Usage: vant habitat token mint <agentId> [ttlMs]', HINT);
            const ttlNum = ttlArg === undefined ? null : Number(ttlArg);
            if (ttlArg !== undefined && !(/^[0-9]+$/.test(String(ttlArg)) && ttlNum > 0 && Number.isSafeInteger(ttlNum))) {
                refuseUsage('Invalid ttlMs: ' + ttlArg + ' (expected a positive whole number)', 'Usage: vant habitat token mint <agentId> [ttlMs]', HINT);
            }
            try {
                const t = h.mintToken(agentId, ttlNum !== null ? { ttlMs: ttlNum } : {});
                console.log('✓ Token minted for', agentId, '(workspace: ' + t.workspace + ')');
                console.log('  token:', t.token);
                console.log('  expires:', new Date(t.expiresAt).toISOString());
                console.log('  Use it: Authorization: Bearer ' + t.token);
                console.log('  (raw token is shown ONCE — only its hash persists)');
                await h.flush();
            } catch (e) {
                console.error('✗', e.message);
                process.exit(1);
            }
        } else if (op === 'verify') {
            const token = _pos(args)[2];
            if (!token) refuseUsage('Missing token.', 'Usage: vant habitat token verify <token>', HINT);
            if (_pos(args).length > 3) refuseUsage('Unexpected argument: ' + _pos(args)[3], 'Usage: vant habitat token verify <token>', HINT);
            const ctx = h.verifyToken(token);
            // A verify VERDICT, not a usage refusal: the command was well-formed
            // and answered "this token is not valid". Exit 1 keeps that distinct
            // from exit 2 (usage), per the house law.
            if (!ctx) { console.error('✗ INVALID (unknown, expired, or agent deregistered)'); process.exit(1); }
            console.log('✓ VALID — registry-verified subject:');
            console.log(JSON.stringify(ctx, null, 2));
        } else if (op === 'list') {
            if (_pos(args).length > 2) refuseUsage('Unexpected argument: ' + _pos(args)[2], 'Usage: vant habitat token list', HINT);
            const list = h.listTokens();
            console.log('Tokens:', list.length ? '' : '(none)');
            for (const t of list) {
                console.log('  -', t.hash, '→', t.agentId, t.expired ? '(EXPIRED)' : '(expires ' + new Date(t.expiresAt).toISOString() + ')');
            }
        } else if (op === 'revoke') {
            const tokenOrHash = _pos(args)[2];
            if (!tokenOrHash) refuseUsage('Missing token or hash.', 'Usage: vant habitat token revoke <token|hash>', HINT);
            if (_pos(args).length > 3) refuseUsage('Unexpected argument: ' + _pos(args)[3], 'Usage: vant habitat token revoke <token|hash>', HINT);
            const ok = h.revokeToken(tokenOrHash);
            await h.flush();
            console.log(ok ? '✓ Revoked' : '✗ No such token');
            process.exit(ok ? 0 : 1);
        } else {
            console.error('Usage: vant habitat token <mint|verify|list|revoke> ...');
            process.exit(2);
        }
    } else {
        console.log('Usage: vant habitat <status|list|init|use|roles|grant|policy|boundaries|can|identity|token> (try -h)');
        process.exit(2);
    }
    }).catch(e => { console.error('Error:', e.message); process.exit(2); });
}

run();
