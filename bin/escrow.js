#!/usr/bin/env node
/**
 * Vant Escrow CLI
 * Escrow operations
 * 
 * Usage:
 *   vant escrow status                       # Show escrow status
 *   vant escrow hold <id>                    # Put in escrow
 *   vant escrow release <id>                 # Release from escrow
 *   vant escrow pool <ws> <amount>           # Set workspace org-pool budget
 *   vant escrow pool <ws>                    # Show workspace org-pool budget
 *   vant escrow cap <ws> <agentId> <limit>   # Cap a member's pool draw
 *   vant escrow pools                        # List all workspace pools
 *   vant escrow daily [<n>]                  # Show or set the install-wide
 *                                            # daily spend cap (audited)
 *   vant escrow reconcile [--since 1d]       # Local estimate vs provider usage
 *                                            # per agent, with the variance
 */

// A token that starts with `-` is a FLAG, never a value (T1050):
// `vant <verb> --typo` used to write garbage into a durable record.
const _isFlag = require('../lib/cli-args').isFlag;
const args = process.argv.slice(2);
const subcmd = args[0] || 'status';

if (subcmd === '-h' || subcmd === '--help' || args.includes('-h') || args.includes('--help')) {
    console.log(`
Vant Escrow CLI - Escrow operations

Usage:
  vant escrow status                    Show escrow status
  vant escrow hold <id>                 Put item in escrow
  vant escrow release <id>              Release from escrow
  vant escrow list                      List escrow items
  vant escrow pool <ws> <amount>        Set workspace org-pool budget
  vant escrow pool <ws>                 Show workspace org-pool budget
  vant escrow cap <ws> <agentId> <n>    Cap a member's pool draw
  vant escrow pools                     List all workspace pools
  vant escrow daily [<n>]               Show or set the install-wide daily
                                        spend cap (0 = off; setting is audited)
  vant escrow reconcile [--since 1d]    Local estimate vs provider usage per
                                        agent, with the variance (--json)
`);
    process.exit(0);
}

function failUsage(msg) {
    console.error(msg);
    process.exit(2);
}

function plainArgs(rest) {
    const bad = rest.find((a) => typeof a === 'string' && _isFlag(a));
    if (bad) failUsage('Unknown option: ' + bad);
    return rest;
}

function finiteNumber(raw, label) {
    if (typeof raw !== 'string' || raw.trim() === '') failUsage(label + ' must be a number');
    const n = Number(raw.trim());
    if (!Number.isFinite(n)) failUsage(label + ' must be a number');
    return n;
}

async function run() {
    const escrow = require('../lib/escrow');

    // pass 77: status/list now read the real ledger (gatherState) instead of
    // getStatus() fields that never existed - held/budget used to print as
    // hardcoded zeros.
    if (subcmd === 'status' || subcmd === 'stat' || subcmd === 'info') {
        if (plainArgs(args.slice(1)).length) failUsage('Usage: vant escrow status');
        const state = escrow.gatherState();
        console.log('Escrow Status:');
        console.log('  Held items:', Object.keys(state.holds || {}).length);
        const agents = Object.entries(state.budgets || {});
        const used = agents.reduce((sum, [, b]) => sum + (b.spent || 0), 0);
        const total = agents.reduce((sum, [, b]) => sum + (b.limit || 0), 0);
        console.log('  Budget used:', used);
        console.log('  Budget total:', total);
        console.log('  Tracked agents:', agents.length);
        console.log('  Approvals:', Object.keys(state.approvals || {}).length);
        console.log('  Quotas:', Object.keys(state.quotas || {}).length);
        // (vant#635) the install-wide daily cap and its remaining headroom.
        const daily = state.daily || {};
        if (daily.refused) {
            console.log('  Daily cap: unavailable (' + (daily.code || 'E_CLOCK_UNTRUSTED') + ')');
        } else if (daily.enforced) {
            console.log('  Daily cap: ' + daily.spent + ' / ' + daily.cap
                + ' (headroom ' + daily.headroom + ', day ' + daily.day
                + ', reset ' + (daily.boundary || '+00:00') + ')');
        } else {
            // The day total is tracked with the cap off too, so a cap set later
            // bounds the whole day (vant#635 gap A).
            console.log('  Daily cap: off (spent today: ' + (daily.spent || 0)
                + '; day ' + (daily.day || 'unknown') + ', reset ' + (daily.boundary || '+00:00')
                + '; set one: vant escrow daily <n>)');
        }
    } else if (subcmd === 'hold' || subcmd === 'lock' || subcmd === 'create') {
        const rest = plainArgs(args.slice(1));
        const id = rest[0];
        if (!id || rest.length !== 1) {
            console.error('Usage: vant escrow hold <id>');
            process.exit(2);
        }
        const e = escrow.create({});
        const result = await e.hold(id, { via: 'cli' });
        e.save();   // pass 77: persist - module-level helpers build throwaway instances
        console.log('Held:', id);
        console.log('  Result:', result.held ? 'SUCCESS' : 'FAILED (' + (result.reason || 'unknown') + ')');
        console.log('  Note: a hold is a reservation with a timeout - it does not debit budget.');
        if (!result.held) process.exit(1);
    } else if (subcmd === 'release' || subcmd === 'unlock' || subcmd === 'unhold') {
        const rest = plainArgs(args.slice(1));
        const id = rest[0];
        if (!id || rest.length !== 1) {
            console.error('Usage: vant escrow release <id>');
            process.exit(2);
        }
        const e = escrow.create({});
        const result = await e.release(id);
        e.save();   // persist
        console.log('Released:', id);
        console.log('  Result:', result.released ? 'SUCCESS' : 'FAILED (' + (result.reason === 'not_found' ? 'not found' : (result.reason || 'unknown')) + ')');
        if (!result.released) process.exit(1);
    } else if (subcmd === 'list' || subcmd === 'ls' || subcmd === 'all') {
        if (plainArgs(args.slice(1)).length) failUsage('Usage: vant escrow list');
        const state = escrow.gatherState();
        const holds = Object.keys(state.holds || {});
        console.log('Escrow items:', holds.length ? holds.join(', ') : '(none)');
        const agents = Object.entries(state.budgets || {});
        if (agents.length) {
            console.log('Budgets:');
            for (const [agent, b] of agents) {
                console.log('  ' + agent + ': spent ' + (b.spent || 0) + ' / ' + (b.limit || 0));
            }
        }
    } else if (subcmd === 'pool' || subcmd === 'budget') {
        // (pass 83) Workspace org-pool budget. Setting REQUIRES the caller
        // to hold admin in that workspace (registry-verified, not
        // self-declared) - same gate as the MCP tool.
        const rest = plainArgs(args.slice(1));
        const ws = rest[0];
        if (!ws || rest.length > 2) { console.error('Usage: vant escrow pool <ws> [amount]'); process.exit(2); }
        const amount = rest[1];
        if (amount === undefined) {
            const pool = escrow.getWorkspacePool(ws);
            console.log('Workspace pool ' + ws + ':');
            console.log('  spent ' + (pool.spent || 0) + ' / ' + (pool.limit || 0) + ' (available ' + (pool.available || 0) + ')');
            return;
        }
        const amountNum = finiteNumber(amount, 'Amount');
        const adminId = process.env.VANT_ADMIN_ID || 'cli-admin';
        const habitat = require('../lib/habitat');
        const h = await habitat.getSharedReady();
        const roles = h.getUserRoles(ws, adminId);
        if (!roles.includes('admin')) {
            console.error('✗ Access denied: admin role required in workspace ' + ws);
            console.error('  (grant one: vant habitat grant ' + ws + ' admin <your-user-id>, or set VANT_ADMIN_ID)');
            process.exit(1);
        }
        const pool = escrow.setWorkspaceBudget(ws, amountNum);
        console.log('✓ Workspace pool ' + ws + ': limit ' + pool.limit + ' (admin: ' + adminId + ')');
    } else if (subcmd === 'cap' || subcmd === 'member') {
        // (pass 83) Member cap on a workspace pool draw (admin-gated).
        const rest = plainArgs(args.slice(1));
        const [ws, agentId, limitArg] = rest;
        if (!ws || !agentId || !limitArg || rest.length !== 3) { console.error('Usage: vant escrow cap <ws> <agentId> <limit>'); process.exit(2); }
        const limit = finiteNumber(limitArg, 'Limit');
        const adminId = process.env.VANT_ADMIN_ID || 'cli-admin';
        const habitat = require('../lib/habitat');
        const h = await habitat.getSharedReady();
        const roles = h.getUserRoles(ws, adminId);
        if (!roles.includes('admin')) {
            console.error('✗ Access denied: admin role required in workspace ' + ws);
            process.exit(1);
        }
        const member = escrow.setWorkspaceMemberLimit(ws, agentId, limit);
        console.log('✓ Member cap ' + agentId + ' @ ' + ws + ': limit ' + member.limit);
    } else if (subcmd === 'pools') {
        if (plainArgs(args.slice(1)).length) failUsage('Usage: vant escrow pools');
        // (pass 83) All workspace pools.
        const pools = escrow.listWorkspacePools();
        console.log('Workspace pools:', pools.length ? '' : '(none)');
        for (const p of pools) {
            console.log('  ' + p.workspace + ': spent ' + p.spent + ' / ' + p.limit + ' (available ' + p.available + ')');
        }
    } else if (subcmd === 'daily' || subcmd === 'daily-cap' || subcmd === 'cap-daily') {
        // (vant#635) Read with no argument; setting is the audited action.
        const rest = plainArgs(args.slice(1));
        if (rest.length > 1) failUsage('Usage: vant escrow daily [<n>]');
        const capArg = rest[0];
        if (capArg === undefined) {
            const w = escrow.getDailyCap();
            if (w.refused) { console.log('Daily cap: unavailable (' + (w.code || 'E_CLOCK_UNTRUSTED') + ')'); return; }
            console.log('Daily spend cap:');
            if (w.enforced) {
                console.log('  spent ' + w.spent + ' / ' + w.cap + ' (headroom ' + w.headroom
                    + ', day ' + w.day + ', reset ' + (w.boundary || '+00:00') + ')');
            } else {
                console.log('  off (spent today: ' + w.spent + ', day ' + (w.day || 'unknown')
                    + ', reset ' + (w.boundary || '+00:00') + ')');
            }
            return;
        }
        const n = finiteNumber(capArg, 'Cap');
        if (n < 0) failUsage('Cap must be a number >= 0 (0 disables it)');
        const by = process.env.VANT_ADMIN_ID || 'cli-admin';
        const r = escrow.setDailyCap(n, { by });
        if (r.changed === false) {
            if (r.error || r.reason || r.code) {
                console.error('✗ Daily cap unchanged: ' + (r.error || r.reason || r.code || 'not changed'));
                process.exit(1);
            }
            console.log('✓ Daily cap already ' + r.cap + ' (by ' + r.by + ', no change)');
            return;
        }
        console.log('✓ Daily cap: ' + r.cap + ' (was ' + r.previous + ', by ' + r.by
            + ', audited: ' + (r.audited ? 'yes' : 'unchanged') + ')');
    } else if (subcmd === 'reconcile') {
        // (vant#634) The variance report. Reads the audit ledger, the same
        // source posture metrics counts, so there is no second store.
        let since = '1d';
        let json = false;
        const rest = args.slice(1);
        for (let i = 0; i < rest.length; i++) {
            const a = rest[i];
            if (a === '--json') {
                json = true;
            } else if (a === '--since') {
                const v = rest[i + 1];
                if (v === undefined || v === '' || _isFlag(v)) {
                    failUsage('Usage: vant escrow reconcile [--since 1d] [--json]');
                }
                since = v;
                i++;
            } else if (_isFlag(a)) {
                failUsage('Unknown option: ' + a);
            } else {
                failUsage('Unexpected argument: ' + a);
            }
        }
        let report;
        try {
            report = escrow.reconcile({ since });
        } catch (e) {
            console.error('✗ reconcile refused: ' + e.message + ' [' + (e.code || 'E_ESCROW_RECONCILE') + ']');
            process.exit(1);
        }
        if (json) {
            console.log(JSON.stringify(report, null, 2));
            return;
        }
        console.log('Usage reconciliation (' + report.since + ' .. ' + report.until + '):');
        if (!report.agents.length) {
            console.log('  no usage rows in the window');
            return;
        }
        console.log('  agent                      calls  estimate actual   delta    variance   over');
        for (const a of report.agents) {
            const pct = a.variance === null ? 'unbounded' : (a.variance * 100).toFixed(1) + '%';
            console.log('  ' + String(a.agent).padEnd(26) + String(a.calls).padStart(5) + '  '
                + String(a.estimate).padEnd(8) + String(a.actual).padEnd(8)
                + String(a.delta).padEnd(8) + pct.padEnd(10) + a.over);
        }
        const t = report.totals;
        console.log('  TOTAL                      ' + String(t.calls).padStart(5) + '  '
            + String(t.estimate).padEnd(8) + String(t.actual).padEnd(8)
            + String(t.delta).padEnd(8) + (t.variance === null ? 'unbounded' : (t.variance * 100).toFixed(1) + '%'));
    } else {
        console.log('Usage: vant escrow <command>');
        process.exit(2);
    }
}

run().catch(console.error);
