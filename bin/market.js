#!/usr/bin/env node
/**
 * Vant Market CLI — knowledge trading + (U6.5 productized) paid skills.
 *
 * Classic surface (knowledge trade):
 *   vant market list <type> <title>
 *   vant market bid <title>
 *   vant market search [type] [tag]
 *   vant market trade <listingId> <buyerId>
 *   vant market stats / get <id> / bids
 *
 * Skills surface (delivery-confirmed paid labor — gated by
 * market.skillsEnabled / VANT_MARKET_SKILLS_ENABLED):
 *   vant market skill-list <title> [--price N] [--kind text|code]
 *                            [--desc <text>] [--seller <agentId>]
 *   vant market skill-buy <listingId> [--buyer <agentId>]
 *   vant market skill-deliver <tradeId> <payload> [--seller <agentId>]
 *                              (payload '-' = read stdin)
 *   vant market skill-settle <tradeId> confirm|refute [--buyer <agentId>]
 *   vant market skill-status <listingId>
 *   vant market skill-sweep
 *   vant market skill-gate [on|off]
 *
 * Exit codes: 0 ok; 1 typed lib error (code on stderr); 2 usage error.
 */
const args = process.argv.slice(2);
const action = args[0];

function flagVal(flag) {
    const i = args.indexOf(flag);
    return i !== -1 && args[i + 1] !== undefined && !args[i + 1].startsWith('--') ? args[i + 1] : undefined;
}

const MARKET_USAGE = 'Usage: vant market <list|bid|search|trade|stats|get|bids|skill-list|skill-buy|skill-deliver|skill-settle|skill-status|skill-sweep|skill-gate> [options]';
const MARKET_HINT = 'Run `vant market --help` for usage.';
const MARKET_ACTIONS = new Set(['list', 'bid', 'search', 'trade', 'stats', 'get', 'bids', 'skill-list', 'skill-buy', 'skill-deliver', 'skill-settle', 'skill-status', 'skill-sweep', 'skill-gate']);
const MARKET_VALUE_FLAGS = new Set(['--agent', '--buyer', '--seller', '--workspace', '--price', '--kind', '--desc', '--supply']);
const MARKET_BOOL_FLAGS = new Set(['--help', '-h']);
const _marketHelp = args.some((a) => a === '-h' || a === '--help' || a === 'help');
const _marketUsageFor = (a) => (a === 'skill-gate' ? 'Usage: vant market skill-gate [on|off]' : MARKET_USAGE);
if (!_marketHelp) {
    // A bare `vant market` falls through to the help block below (exit 2);
    // never report the invented default back as an unknown subcommand.
    if (action && !MARKET_ACTIONS.has(action)) {
        console.error((String(action).startsWith('-') ? 'Unknown option: ' : 'Unknown subcommand: ') + action);
        console.error(_marketUsageFor(action));
        console.error(MARKET_HINT);
        process.exit(2);
    }
    if (action) for (let i = 1; i < args.length; i++) {
        const a = String(args[i]);
        if (!a.startsWith('-')) continue;
        const name = a.includes('=') ? a.slice(0, a.indexOf('=')) : a;
        if (MARKET_BOOL_FLAGS.has(name)) continue;
        const usage = _marketUsageFor(action);
        if (MARKET_VALUE_FLAGS.has(name)) {
            const v = a.includes('=') ? a.slice(a.indexOf('=') + 1) : args[i + 1];
            if (v === undefined || v === '' || String(v).startsWith('-')) {
                console.error('Option ' + name + ' needs a value');
                console.error(usage);
                console.error(MARKET_HINT);
                process.exit(2);
            }
            if (!a.includes('=')) i++;
            continue;
        }
        console.error('Unknown option: ' + a);
        console.error(usage);
        console.error(MARKET_HINT);
        process.exit(2);
    }
}

const market = require('../lib/market');
const config = require('../lib/config');
const errors = require('../lib/error');
const { statusForResult, formatRefusal } = require('../lib/status-result');

function callerId() {
    // The CLI process identity: explicit flag > VANT_AGENT_ID > 'cli'
    const viaFlag = flagVal('--agent') || flagVal('--seller') || flagVal('--buyer');
    return viaFlag || process.env.VANT_AGENT_ID || 'cli';
}

// (round 122) One verdict shape for both refusal paths: statusForResult gives
// the table class, formatRefusal the '[CODE STATUS] (retry after Ns)' tail.
function _verdictFor(r) {
    const v = statusForResult(r);
    if (v.refusal) return v;
    // Legacy contract: a returned object with `error` is a refusal even when
    // extra data fields sit beside it; flag it so the helper classifies it.
    if (r && typeof r === 'object' && r.error) {
        return statusForResult(Object.assign({}, r, { ok: false }));
    }
    return v;
}

function _refusalLine(r) {
    const v = _verdictFor(r);
    const raw = r && typeof r.error === 'string' ? r.error : null;
    const detail = v.detail
        || (raw && raw !== v.code ? raw : null)
        || v.message || 'refused';
    return detail + ' ' + formatRefusal(v);
}

function _fail(r) {
    console.error('Market refused: ' + _refusalLine(r));
    process.exit(1);
}

// (round 54) The classic verbs printed the tool answer and exited 0 even when
// it was {error:'Listing not found'} - a refusal that looks like a result to
// every script. Print the answer (the JSON contract) and make the exit status
// equal the verdict.
function _printVerdict(out) {
    console.log(JSON.stringify(out, null, 2));
    if (out && typeof out === 'object' && out.error) {
        console.error('Market refused: ' + _refusalLine(out));
        process.exit(1);
    }
    return out;
}

// Give the CLI process the capabilities the market gates demand
// (same shape the other operator CLIs use — session only, never persisted).
require('../lib/sandbox').defaultSandbox.setCapabilities({
    canRead: true, canWrite: true, canTrade: true, canSpawn: true
});

(async () => {
    const ctx = { agentId: callerId(), consentGiven: true, userCtx: { consentGiven: true } };

    switch (action) {
        case 'list': case 'bid': case 'search': case 'trade': case 'stats': case 'get': case 'bids': {
            // Classic surface unchanged (kept minimal here; see the old verbs)
            const mcp = require('../lib/mcp');
            const param1 = args[1], param2 = args[2];
            if (action === 'list') {
                if (!param1 || !param2) { console.error('Usage: vant market list <type> <title>'); process.exit(2); }
                // (round 123) Identity rides only through `context.agentId`:
                // `market_list` does not declare a `seller` argument, and an
                // undeclared field is refused before the handler runs.
                _printVerdict(await mcp.execute('market_list', {
                    type: param1, title: param2,
                    summary: args.slice(3).join(' ') || 'Listed via CLI',
                    tags: ['cli'], context: ctx
                }));
            } else if (action === 'bid') {
                if (!param1) { console.error('Usage: vant market bid <title>'); process.exit(2); }
                _printVerdict(await mcp.execute('market_bid', {
                    title: param1, description: args.slice(2).join(' ') || 'Bid via CLI',
                    bidder: callerId(), tags: ['cli'], context: ctx
                }));
            } else if (action === 'search') {
                const filters = {};
                if (param1 && !param1.startsWith('-')) filters.type = param1;
                if (param2 && !param2.startsWith('-')) filters.tags = [param2];
                _printVerdict(await mcp.execute('market_search', filters));
            } else if (action === 'trade') {
                if (!param1 || !param2) { console.error('Usage: vant market trade <listingId> <buyerId>'); process.exit(2); }
                _printVerdict(await mcp.execute('market_trade', { listingId: param1, buyerId: param2, context: ctx }));
            } else if (action === 'stats') {
                _printVerdict(await mcp.execute('market_stats', {}));
            } else if (action === 'get') {
                if (!param1) { console.error('Usage: vant market get <listingId>'); process.exit(2); }
                _printVerdict(await mcp.execute('market_get', { listingId: param1 }));
            } else {
                _printVerdict(await mcp.execute('market_getBids', {}));
            }
            break;
        }

        case 'skill-list': {
            const title = args[1];
            if (!title) { console.error('Usage: vant market skill-list <title> [--price N] [--kind text|code] [--desc <text>] [--seller <id>] [--supply N|Infinity]'); process.exit(2); }
            const payloadKind = flagVal('--kind') || 'text';
            const priceRaw = flagVal('--price');
            const price = priceRaw !== undefined ? Number(priceRaw) : undefined;
            if (priceRaw !== undefined && (!Number.isFinite(price))) { console.error('Market refused: --price must be a number\n  code: E_SKILL_PRICE'); process.exit(1); }
            // (QC pass-205) Supply parity with the library: default is
            // unlimited labor; an explicit finite count is enforced at
            // buy time (E_SKILL_SOLD_OUT). 'Infinity' names the default
            // explicitly; anything else must be a positive integer.
            let supply;
            const supplyRaw = flagVal('--supply');
            if (supplyRaw !== undefined) {
                if (supplyRaw === 'Infinity' || supplyRaw === 'unlimited') {
                    supply = Infinity;
                } else {
                    supply = Number(supplyRaw);
                    if (!Number.isInteger(supply) || supply <= 0) {
                        console.error('Market refused: --supply must be a positive integer (or Infinity)\n  code: E_SKILL_SUPPLY');
                        process.exit(1);
                    }
                }
            }
            // Payload is NOT accepted at listing time — payloads are validated
            // AT DELIVERY (the contract: delivery never blesses unverified bytes).
            const r = await market.listSkill({
                title, payloadKind, price,
                ...(supply !== undefined ? { supply } : {}),
                description: flagVal('--desc') || 'Listed via CLI'
            }, ctx);
            if (r && r.error) return _fail(r);
            console.log(`\n✓ Skill listed: ${r.listingId}`);
            console.log(`  title:       ${title}`);
            console.log(`  price:       ${r.listing.price} credits`);
            console.log(`  supply:      ${r.listing.supply === Infinity ? 'unlimited (labor)' : r.listing.supply}`);
            console.log(`  payloadKind: ${payloadKind} (payload validated at delivery)`);
            console.log(`  seller:      ${r.listing.seller || 'anonymous'}`);
            console.log(`\nBuyer pays BEFORE seeing the payload — settle only after delivery.`);
            break;
        }

        case 'skill-buy': {
            const listingId = args[1];
            if (!listingId) { console.error('Usage: vant market skill-buy <listingId> [--buyer <id>]'); process.exit(2); }
            const r = await market.buySkill(listingId, callerId(), { agentId: callerId(), workspace: flagVal('--workspace') });
            if (r && r.error) return _fail(r);
            console.log(`\n✓ Bought (escrow HELD, no debit yet): ${r.tradeId}`);
            console.log(`  hold: ${r.escrowHold}`);
            console.log(`  state: ${r.state} — seller delivers, then YOU settle (confirm|refute).`);
            break;
        }

        case 'skill-deliver': {
            const tradeId = args[1];
            let payload = args.slice(2).find((a, i, arr) => !a.startsWith('--') && (i === 0 || !arr[i - 1].startsWith('--')));
            if (!tradeId || payload === undefined) { console.error('Usage: vant market skill-deliver <tradeId> <payload|-> [--seller <id>]'); process.exit(2); }
            if (payload === '-') payload = require('fs').readFileSync(0, 'utf8');
            payload = String(payload);
            const r = await market.deliverSkill(tradeId, payload, { agentId: callerId() });
            if (r && r.error) return _fail(r);
            console.log(`\n✓ Delivered: ${r.tradeId}`);
            console.log(`  payloadHash: ${r.payloadHash}`);
            console.log(`  awaiting the buyer's settle (confirm|refute) — delivery verified nothing.`);
            break;
        }

        case 'skill-settle': {
            const tradeId = args[1];
            const decision = args[2];
            if (!tradeId || (decision !== 'confirm' && decision !== 'refute')) {
                console.error('Usage: vant market skill-settle <tradeId> confirm|refute [--buyer <id>]');
                process.exit(2);
            }
            const r = await market.settleSkill(tradeId, decision, { agentId: callerId() });
            if (r && r.error) return _fail(r);
            if (decision === 'confirm') {
                console.log(`\n✓ Settled (CONFIRM — escrow debited): ${r.tradeId}`);
                console.log(`  payloadHash: ${r.payloadHash}`);
                console.log(`  trust feed: ${r.trustWritten ? 'positive record written for the seller' : '⚠ record failed'}`);
            } else {
                console.log(`\n✓ Settled (REFUTE — hold released, NO debit): ${r.tradeId}`);
                console.log(`  trust feed: ${r.trustWritten ? 'negative record written for the seller' : '⚠ record failed'}`);
            }
            break;
        }

        case 'skill-status': {
            const listingId = args[1];
            if (!listingId) { console.error('Usage: vant market skill-status <listingId>'); process.exit(2); }
            const r = await market.skillStatus(listingId);
            if (r && r.error) return _fail(r);
            console.log(`\nSkill: ${r.title} (${r.listingId})`);
            console.log(`  price:       ${r.price} credits`);
            console.log(`  payloadKind: ${r.payloadKind}`);
            console.log(`  seller:      ${r.seller} (legacy rep: ${JSON.stringify(r.sellerReputation)})`);
            if (r.reputation) {
                console.log(`  market rep:  score=${r.reputation.score} tx=${r.reputation.transactions} buyers=${r.reputation.distinctBuyers}` + (r.reputation.shillSuspicion ? ` ALERT: ${r.reputation.shillSuspicion} (top buyer owns ${Math.round(r.reputation.maxBuyerShare * 100)}% of sales)` : ''));
            }
            console.log(`  revoked:     ${r.revoked}`);
            console.log(`  awaiting buyer confirmation: ${r.awaitingConfirmation}`);
            break;
        }

        case 'skill-sweep': {
            // (U6.6) on-demand evidence sweep: release stale pending_delivery
            // holds. Read-only on young trades; a sweep of nothing exits 0.
            const r = await market.skillSweep({ agentId: callerId() });
            if (r && r.error) return _fail(r);
            if (r.timedOut === 0) {
                console.log(`✓ sweep clean — no trades exceeded the TTL (${r.ttlMs}ms).`);
            } else {
                console.log(`✓ swept ${r.timedOut} stale trade(s) (TTL ${r.ttlMs}ms):`);
                for (const t of r.trades) console.log(`  - ${t.tradeId} (listing ${t.listingId}) aged ${t.agedMs}ms — hold released, NO debit, no trust penalty`);
            }
            break;
        }

        case 'skill-gate': {
            // Honest knob: turn the surface on/off for this brain. Reads the
            // LIVE value when queried (env alias > brain config > default off).
            if (args.slice(1).some((a) => a === '-h' || a === '--help')) {
                console.log('Usage: vant market skill-gate [on|off]');
                process.exit(0);
            }
            if (args.length > 2) {
                console.error('Usage: vant market skill-gate [on|off]');
                process.exit(2);
            }
            const want = args[1];
            if (want !== undefined && want.startsWith('-')) {
                console.error('Unknown option: ' + want);
                process.exit(2);
            }
            if (want === 'on' || want === 'true' || want === '1') {
                // (U6.5) config.set is setFlag (session-only); the persisted
                // write is setConfig (pass-95 precedent from vant config set).
                const setRes = config.setConfig('market.skillsEnabled', true);
                if (setRes && setRes.error) { console.error('Gate set failed: ' + setRes.error); process.exit(1); }
                console.log('✓ market.skillsEnabled = true' + (setRes.persisted ? ' (persisted to the ' + setRes.brain + ' brain config)' : ' (runtime only)'));
            } else if (want === 'off' || want === 'false' || want === '0') {
                const setRes = config.setConfig('market.skillsEnabled', false);
                if (setRes && setRes.error) { console.error('Gate set failed: ' + setRes.error); process.exit(1); }
                console.log('✓ market.skillsEnabled = false' + (setRes.persisted ? ' (persisted to the ' + setRes.brain + ' brain config)' : ' (runtime only)'));
            } else {
                const on = market.skillGate ? market.skillGate() : config.get('market.skillsEnabled');
                console.log(`market.skillsEnabled = ${on}`);
                console.log('  env alias: VANT_MARKET_SKILLS_ENABLED=true|1 (strongest)');
                console.log('  toggle:    vant market skill-gate on|off');
                if (!on) process.exit(3); // discoverable-not-active: distinct code
            }
            break;
        }

        default: {
            console.log(`Vant Market CLI - knowledge trading + paid skills

Knowledge trade:
  vant market list <type> <title>      List knowledge
  vant market bid <title>              Post a bid
  vant market search [type] [tag]      Search listings
  vant market trade <id> <buyer>       Execute trade
  vant market stats | get <id> | bids

Paid skills (delivery-confirmed; gated: market.skillsEnabled):
  vant market skill-list <title> [--price N] [--kind text|code] [--desc <t>]
                                 [--seller <agentId>] [--supply N|Infinity]
                                 List a skill (payload comes at DELIVERY)
  vant market skill-buy <id> [--buyer <agentId>] [--workspace <name>]
                                 Buy: escrow HOLD, no debit until you confirm
  vant market skill-deliver <tradeId> <payload|-> [--seller <agentId>]
                                 Seller delivers the payload (hash recorded)
  vant market skill-settle <tradeId> confirm|refute [--buyer <agentId>]
                                 Buyer settles: confirm debits + rep-up;
                                 refute releases the hold (no debit) + rep-down
  vant market skill-status <listingId>
                                 Pre-trade snapshot incl. seller reputation
                                 + shill-resistant market rep (concentration flag)
  vant market skill-sweep        Release stale pending_delivery holds (TTL
                                 evidence rules; no debit, no trust penalty)
  vant market skill-gate [on|off]  Show/toggle the marketplace gate

Exit codes: 0 ok | 1 typed lib error | 2 usage | 3 skill gate off`);
            // (round 18) This block DOCUMENTS rc 2 for usage and returned 0.
            // (round 20) A help request prints this same block and exits 0 -
            // cli-smoke's standing contract; round 18's blanket rc 2 broke it.
            process.exit(/^(-h|--help|help)$/.test(String(action || '')) ? 0 : 2);
        }
    }
})().catch(e => {
    // (round 122) a THROWN refusal maps through the same status + retry table.
    const code = e && typeof e.code === 'string' && e.code ? e.code : null;
    const status = errors.httpStatusFor(e);
    const retryAfterSeconds = status === 429 ? errors.retryAfterFor(e, {}) : null;
    console.error('Error: ' + (e && e.message ? e.message : String(e)) + ' ' +
        formatRefusal({ code, status, retryAfterSeconds }));
    process.exit(1);
});
