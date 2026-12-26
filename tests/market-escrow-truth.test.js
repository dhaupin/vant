#!/usr/bin/env node
'use strict';
// Hermetic: this suite owns its brain; the operator's active brain is never touched.
require('./scratch-brain').scratchBrain('qc-market-escrow');

/**
 * Market escrow TRUTH gates (lib/market.js, 2026-12-04)
 *
 * One question: does a settlement report what actually happened to the money?
 * Every answer here used to be yes, and every one was measured lying:
 *
 *   - _persist() was fire-and-forget. stateStore.persistMerged can THROW (a
 *     denied state read, a refused write), and the settle debited BEFORE calling
 *     it: the caller got an exception, the buyer was 25 credits lighter, and the
 *     durable row still said 'delivered', so a restart could settle it again.
 *   - _releaseBudget()'s answer was dropped. A refute whose release was refused
 *     answered {settled:true, decision:'refute'} and marked the row 'refuted'
 *     with the buyer's credit still held; a confirm whose release was refused
 *     answered a clean settle with the debit AND the hold both standing.
 *   - skillSweep() released a hold, ignored the refusal, then marked the trade
 *     'timed_out' and restored its supply - a settled timeout over locked money.
 *   - buySkill() wrote the trade row with the same fire-and-forget _persist()
 *     AFTER creating the escrow hold: a refused write threw with the hold live
 *     and no trade id for the caller to release it by.
 *   - the settle decided from process memory (_hydrate() is one-shot), so two
 *     processes that hydrated a delivered trade BOTH settled it: two children,
 *     two settled:true, two debits.
 *
 * Pins M1..M7 each fail on the reverted lib/market.js (the pre-fix value is in
 * the failure message); M8 is the control that holds both ways. The faults are
 * injected at the real collaborator (stateStore.persistMerged / escrow.release),
 * never at the market's own logic, so a pin measures the failure the product
 * would see.
 *
 * (2026-12-05, markethold) M9..M11 are the refusal-MESSAGE class: escrow answers
 * a refused hold with `{held:false, reason, heldBy}` (wave 7), and market read
 * only `.error` - so a hold owned by another agent printed "unknown", and an
 * `unknown_workspace` budget refusal printed "Insufficient budget". M12 is the
 * control that keeps the plain money answer byte-identical.
 *
 * Run: node tests/market-escrow-truth.test.js
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const marketMod = require(path.join(ROOT, 'lib', 'market'));
const escrow = require(path.join(ROOT, 'lib', 'escrow'));
const config = require(path.join(ROOT, 'lib', 'config'));
const stateStore = require(path.join(ROOT, 'lib', 'state-store'));
const brainPath = require(path.join(ROOT, 'lib', 'brain')).getBrainPath();
require(path.join(ROOT, 'lib', 'sandbox')).defaultSandbox.setCapabilities({
    canRead: true, canWrite: true, canTrade: true, canSpawn: true
});
config.set('market.skillsEnabled', true);

let passed = 0, failed = 0;
function report(name, okFlag, detail) {
    if (okFlag) { passed++; console.log('  ✓ ' + name); }
    else { failed++; console.log('  ✗ ' + name + ': ' + detail); }
}
async function pin(name, fn) {
    try {
        await fn();
        report(name, true);
    } catch (e) {
        report(name, false, (e && e.message ? e.message : String(e)).split('\n')[0]);
    }
}

function budget(agent, amount) {
    const esc = escrow.create ? escrow.create() : new escrow.Escrow();
    if (esc.setBudget) esc.setBudget(agent, amount);
    return esc;
}
function available(agent, probe) {
    const esc = escrow.create ? escrow.create() : new escrow.Escrow();
    return esc.canSpend(agent, probe);
}
function diskTrades() {
    try {
        const raw = fs.readFileSync(path.join(brainPath, 'state', 'market.json'), 'utf8');
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed.trades) ? parsed.trades : [];
    } catch (e) {
        return [];
    }
}

/** A delivered, unsettleable-looking trade: real listing, real hold, real payload. */
async function delivered(price, buyer, tag) {
    budget(buyer, 200);
    const listed = await marketMod.listSkill(
        { title: tag, payloadKind: 'text', price },
        { agentId: tag + '-seller', consentGiven: true }
    );
    assert(listed && listed.listingId, 'listing refused: ' + JSON.stringify(listed));
    const bought = await marketMod.buySkill(listed.listingId, buyer, { agentId: buyer, consentGiven: true });
    assert(bought && bought.bought === true, 'buy refused: ' + JSON.stringify(bought));
    const deliveredRow = await marketMod.deliverSkill(bought.tradeId, 'the deliverable', { agentId: tag + '-seller' });
    assert(deliveredRow && deliveredRow.delivered !== false, 'delivery refused: ' + JSON.stringify(deliveredRow));
    return { listingId: listed.listingId, tradeId: bought.tradeId, holdId: bought.escrowHold };
}

/** Inject a fault at a real collaborator and always put it back. */
async function fault(obj, key, impl, body) {
    const real = obj[key];
    obj[key] = impl(real);
    try {
        return await body();
    } finally {
        obj[key] = real;
    }
}

async function main() {
    console.log('\n💰 MARKET ESCROW TRUTH (lib/market.js)\n');

    // ---------------------------------------------------------------- M1 ---
    // The state write behind a confirm is refused. Pre-fix: settleSkill THREW
    // ("state write refused (simulated)") with the debit already applied -
    // available 175 of 200 measured.
    await pin('M1 a refused state write before the debit moves NO money and answers typed', async () => {
        marketMod.clearState();
        const t = await delivered(25, 'm1-buyer', 'm1-skill');
        const out = await fault(stateStore, 'persistMerged', () => () => {
            throw new Error('state write refused (simulated)');
        }, async () => {
            let answer = null;
            try {
                answer = await marketMod.settleSkill(t.tradeId, 'confirm', { agentId: 'm1-buyer' });
            } catch (e) {
                answer = { threw: e.message };
            }
            return answer;
        });
        assert(!out.threw, 'settle threw instead of answering: ' + out.threw);
        assert(out.settled !== true, 'settle reported a settlement: ' + JSON.stringify(out));
        assert(/^E_/.test(String(out.code)), 'no typed code: ' + JSON.stringify(out));
        assert.strictEqual(out.debitApplied, false, 'debitApplied should be false: ' + JSON.stringify(out));
        const headroom = available('m1-buyer', 199);
        assert.strictEqual(headroom.allowed, true, 'A DEBIT LANDED ANYWAY: ' + JSON.stringify(headroom));
    });

    // ---------------------------------------------------------------- M2 ---
    // The INTENT write succeeds and the OUTCOME write is refused: the debit is
    // real, so the answer must say uncommitted and the durable row must carry the
    // intent (a peer that reads it refuses to debit again). Pre-fix: an
    // exception, no settleIntent anywhere, and a row that still reads delivered.
    await pin('M2 a refused outcome write reports the real debit as UNCOMMITTED and leaves a durable intent', async () => {
        marketMod.clearState();
        const t = await delivered(40, 'm2-buyer', 'm2-skill');
        const out = await fault(stateStore, 'persistMerged', (real) => {
            let calls = 0;
            return (...args) => {
                calls++;
                if (calls >= 2) throw new Error('outcome write refused (simulated)');
                return real.apply(stateStore, args);
            };
        }, async () => {
            let answer = null;
            try {
                answer = await marketMod.settleSkill(t.tradeId, 'confirm', { agentId: 'm2-buyer' });
            } catch (e) {
                answer = { threw: e.message };
            }
            return answer;
        });
        assert(!out.threw, 'settle threw instead of answering: ' + out.threw);
        assert(out.settled !== true, 'an unwritten settlement read as settled: ' + JSON.stringify(out));
        assert.strictEqual(out.code, 'E_MARKET_UNCOMMITTED', 'expected E_MARKET_UNCOMMITTED, got ' + JSON.stringify(out));
        assert.strictEqual(out.debitApplied, true, 'the answer must name the real debit: ' + JSON.stringify(out));
        const debit = available('m2-buyer', 199);
        assert.strictEqual(debit.allowed, false, 'the debit did not land - the pin is meaningless: ' + JSON.stringify(debit));
        const row = diskTrades().find((x) => x && x.id === t.tradeId);
        assert(row, 'no durable trade row at all');
        assert(row.settleIntent && row.settleIntent.decision === 'confirm',
            'no durable settle intent, so a peer would debit again: ' + JSON.stringify(row.settleIntent));
    });

    // ---------------------------------------------------------------- M3 ---
    // Refute whose hold release is refused: the credit is still locked, so the
    // trade is not refuted. Pre-fix: {settled:true, decision:'refute'} and the
    // row 'refuted' with the hold still standing.
    await pin('M3 a refute whose hold release is refused refuses, and the trade stays delivered', async () => {
        marketMod.clearState();
        const t = await delivered(10, 'm3-buyer', 'm3-skill');
        const out = await fault(escrow, 'release', () => () => ({ released: false, error: 'hold store unavailable (simulated)' }), () =>
            marketMod.settleSkill(t.tradeId, 'refute', { agentId: 'm3-buyer' })
        );
        assert.strictEqual(out.settled, undefined, 'refute reported a settlement over a live hold: ' + JSON.stringify(out));
        assert.strictEqual(out.code, 'E_HOLD_RELEASE', 'expected E_HOLD_RELEASE, got ' + JSON.stringify(out));
        assert.strictEqual(out.holdReleased, false, 'holdReleased should be false: ' + JSON.stringify(out));
        const row = marketMod.getTrade(t.tradeId);
        assert.strictEqual(row.skillState, 'delivered', 'the trade was marked refuted: ' + JSON.stringify(row.skillState));
    });

    // ---------------------------------------------------------------- M4 ---
    // Confirm whose hold release is refused: the debit is real and the hold is
    // still standing, which is double exposure. The settle stands (the money
    // moved) but the answer must name the orphaned hold. Pre-fix: no such field.
    await pin('M4 a confirm whose hold release is refused names the orphaned hold', async () => {
        marketMod.clearState();
        const t = await delivered(30, 'm4-buyer', 'm4-skill');
        const out = await fault(escrow, 'release', () => () => ({ released: false, error: 'hold store unavailable (simulated)' }), () =>
            marketMod.settleSkill(t.tradeId, 'confirm', { agentId: 'm4-buyer' })
        );
        assert.strictEqual(out.settled, true, 'the confirmed settle did not stand: ' + JSON.stringify(out));
        assert.strictEqual(out.holdReleased, false, 'the orphaned hold is not reported: ' + JSON.stringify(out));
        assert(/hold store unavailable/.test(String(out.holdReleaseError)),
            'the release refusal is not named: ' + JSON.stringify(out.holdReleaseError));
    });

    // ---------------------------------------------------------------- M5 ---
    // Sweep with a refused release: the credit is still held, so the trade is not
    // timed out. Pre-fix: timedOut:1 and the row 'timed_out' (supply restored).
    await pin('M5 a sweep whose hold release is refused reports the trade STUCK, not timed out', async () => {
        marketMod.clearState();
        // Past the DEFAULT TTL (72h): no config override is set here on purpose,
        // so the pin measures the shipped default rather than a test knob.
        const aged = Date.now() - (100 * 60 * 60 * 1000);
        marketMod.restoreState({
            listings: [['listing_stuck', {
                id: 'listing_stuck', type: 'skill', seller: 'm5-seller', price: 5, supply: Infinity,
                trades: 1, title: 'stuck-skill', payloadKind: 'text', createdAt: aged
            }]],
            bids: [],
            trades: [['trade_stuck', {
                id: 'trade_stuck', listingId: 'listing_stuck', seller: 'm5-seller', buyer: 'm5-buyer',
                price: 5, holdId: 'skill:listing_stuck:m5-buyer', debit: null, timestamp: aged,
                completed: false, skillState: 'pending_delivery'
            }]]
        });
        const out = await fault(escrow, 'release', () => () => ({ released: false, error: 'hold store unavailable (simulated)' }), () =>
            marketMod.skillSweep({})
        );
        assert.strictEqual(out.timedOut, 0, 'a sweep reported a timeout over a live hold: ' + JSON.stringify(out).slice(0, 200));
        assert(Array.isArray(out.stuck) && out.stuck.length === 1,
            'the stuck trade is not reported: ' + JSON.stringify(out.stuck));
        const row = marketMod.getTrade('trade_stuck');
        assert.strictEqual(row.skillState, 'pending_delivery', 'the row was marked timed_out: ' + JSON.stringify(row.skillState));
    });

    // ---------------------------------------------------------------- M6 ---
    // Buy whose state write is refused: the hold exists and no trade row does.
    // Pre-fix: buySkill THREW, the hold stayed, and the caller never learned its
    // id (the row carrying it was never written).
    await pin('M6 a buy whose state write is refused releases its hold and answers typed', async () => {
        marketMod.clearState();
        budget('m6-buyer', 100);
        const listed = await marketMod.listSkill({ title: 'm6-skill', payloadKind: 'text', price: 60 },
            { agentId: 'm6-seller', consentGiven: true });
        assert(listed && listed.listingId, 'listing refused: ' + JSON.stringify(listed));
        const out = await fault(stateStore, 'persistMerged', () => () => {
            throw new Error('state write refused (simulated)');
        }, async () => {
            let answer = null;
            try {
                answer = await marketMod.buySkill(listed.listingId, 'm6-buyer', { agentId: 'm6-buyer', consentGiven: true });
            } catch (e) {
                answer = { threw: e.message };
            }
            return answer;
        });
        assert(!out.threw, 'buy threw instead of answering: ' + out.threw);
        assert.strictEqual(out.code, 'E_MARKET_PERSIST', 'expected E_MARKET_PERSIST, got ' + JSON.stringify(out));
        const headroom = available('m6-buyer', 60);
        assert.strictEqual(headroom.allowed, true, 'the hold was left standing: ' + JSON.stringify(headroom));
        const row = diskTrades().find((x) => x && x.listingId === listed.listingId);
        assert(!row, 'a trade row was left behind for a buy that was refused');
    });

    // ---------------------------------------------------------------- M7 ---
    // Two processes, both hydrated while the trade was delivered. Pre-fix: both
    // answered {settled:true} (measured: ["A:{settled:true}","B:{settled:true}"]).
    await pin('M7 two processes settling the same trade: exactly one moves money', async () => {
        marketMod.clearState();
        const t = await delivered(35, 'm7-buyer', 'm7-skill');
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'market-escrow-race-'));
        const go = path.join(dir, 'go');
        const childSrc = (tag) => `
            const market = require(${JSON.stringify(path.join(ROOT, 'lib', 'market'))});
            const config = require(${JSON.stringify(path.join(ROOT, 'lib', 'config'))});
            const escrow = require(${JSON.stringify(path.join(ROOT, 'lib', 'escrow'))});
            require(${JSON.stringify(path.join(ROOT, 'lib', 'sandbox'))}).defaultSandbox.setCapabilities({ canRead: true, canWrite: true, canTrade: true, canSpawn: true });
            config.set('market.skillsEnabled', true);
            const e = escrow.create ? escrow.create() : new escrow.Escrow();
            if (e.setBudget) e.setBudget('m7-buyer', 200);
            const fs = require('fs');
            const t0 = Date.now();
            while (!fs.existsSync(${JSON.stringify(go)}) && Date.now() - t0 < 20000) { /* race start */ }
            (async () => {
                const r = await market.settleSkill(${JSON.stringify(t.tradeId)}, 'confirm', { agentId: 'm7-buyer' });
                console.log('${tag}:' + JSON.stringify({ settled: r && r.settled, code: r && r.code }));
            })().catch((err) => console.log('${tag}:' + JSON.stringify({ threw: err.message })));
        `;
        const outs = [];
        const runs = ['A', 'B'].map((tag) => {
            const file = path.join(dir, 'child-' + tag + '.js');
            fs.writeFileSync(file, childSrc(tag));
            const p = spawn(process.execPath, [file], {
                env: { ...process.env }, stdio: ['ignore', 'pipe', 'pipe'],
                // (child-bounds) a hung child must die with its name attached.
                timeout: 60000, killSignal: 'SIGKILL'
            });
            p.stdout.on('data', (d) => outs.push(d.toString().trim()));
            p.stderr.on('data', () => { /* a child's stderr is its own verdict */ });
            return new Promise((res) => p.on('close', res));
        });
        await new Promise((r) => setTimeout(r, 1500));   // both past hydrate, inside the race window
        fs.writeFileSync(go, 'go');
        await Promise.all(runs);
        const settledTwice = outs.filter((o) => /"settled":true/.test(o));
        assert.strictEqual(settledTwice.length, 1,
            'two settlements for one trade: ' + JSON.stringify(outs));
        const loser = outs.filter((o) => !/"settled":true/.test(o));
        assert(loser.length === 1 && /E_SKILL_ALREADY_SETTLED|E_SKILL_SETTLE_UNCOMMITTED/.test(loser[0]),
            'the losing settle did not name why: ' + JSON.stringify(outs));
    });

    // ---------------------------------------------------------------- M8 ---
    // Control: the happy path still settles once, releases the hold, debits once,
    // and refuses the second attempt.
    await pin('M8 control: one confirm debits exactly once, releases, and refuses a replay', async () => {
        marketMod.clearState();
        const t = await delivered(30, 'm8-buyer', 'm8-skill');
        const first = await marketMod.settleSkill(t.tradeId, 'confirm', { agentId: 'm8-buyer' });
        assert.strictEqual(first.settled, true, 'a clean confirm refused: ' + JSON.stringify(first));
        // Deliberately only facts that hold BEFORE and AFTER this change (the
        // named holdReleased field is M4's business, not the control's).
        const stillRich = available('m8-buyer', 170);
        assert.strictEqual(stillRich.allowed, true, 'more than one debit landed: ' + JSON.stringify(stillRich));
        const overdraft = available('m8-buyer', 171);
        assert.strictEqual(overdraft.allowed, false, 'the price was not debited: ' + JSON.stringify(overdraft));
        const again = await marketMod.settleSkill(t.tradeId, 'confirm', { agentId: 'm8-buyer' });
        assert.strictEqual(again.code, 'E_SKILL_ALREADY_SETTLED', 'a replay was not refused: ' + JSON.stringify(again));
    });

    // ---------------------------------------------------------------- M9 ---
    // (2026-12-05, markethold) A refused escrow hold printed "unknown".
    // Pre-fix: {"error":"Could not hold budget: unknown"} for a hold owned by
    // another agent - the reason (and the owner) never reached the caller.
    await pin('M9 a refused trade hold names the reason and the owner', async () => {
        marketMod.clearState();
        budget('m9-buyer', 200);
        const listed = await marketMod.list(
            'service',
            { title: 'm9-listing', price: 5, seller: 'm9-seller' },
            { agentId: 'm9-seller', consentGiven: true }
        );
        const listingId = listed.id || listed.listingId || (listed.listing && listed.listing.id);
        assert(listingId, 'listing refused: ' + JSON.stringify(listed));
        // The hold id is now per-trade. Seed the collision on the ACTUAL hold
        // id the trade mints by wrapping the real escrow hold once; the second
        // call still runs the real ownership check and answers held_by_other_agent.
        const realHold = escrow.hold;
        let seededHoldId = null;
        escrow.hold = (holdId, condition) => {
            if (!seededHoldId && String(holdId).startsWith('trade:')) {
                const seed = realHold(holdId, { amount: 5, agent: 'm9-other-agent' });
                assert(seed && seed.held === true, 'the colliding pre-hold was refused: ' + JSON.stringify(seed));
                seededHoldId = holdId;
            }
            return realHold(holdId, condition);
        };
        let out;
        try {
            out = await marketMod.trade(listingId, 'm9-buyer', { agentId: 'm9-buyer', consentGiven: true });
        } finally {
            escrow.hold = realHold;
            if (seededHoldId) escrow.release(seededHoldId, { agent: 'm9-other-agent' });
        }
        assert(seededHoldId, 'trade did not attempt an escrow hold');
        assert(out && out.error, 'the trade was not refused: ' + JSON.stringify(out));
        assert(!/unknown/.test(out.error), 'the refusal still prints "unknown": ' + out.error);
        assert(/held_by_other_agent/.test(out.error), 'the refusal does not name the reason: ' + out.error);
        assert(/m9-other-agent/.test(out.error), 'the refusal does not name the owner: ' + out.error);
    });

    // --------------------------------------------------------------- M10 ---
    // Same class on the skills path (buySkill's own hold).
    await pin('M10 a refused skill hold names the reason, not "unknown"', async () => {
        marketMod.clearState();
        budget('m10-buyer', 200);
        const listed = await marketMod.listSkill(
            { title: 'm10-skill', payloadKind: 'text', price: 5 },
            { agentId: 'm10-seller', consentGiven: true }
        );
        assert(listed && listed.listingId, 'listing refused: ' + JSON.stringify(listed));
        // The skill hold id is now skill:<tradeId>; seed the collision on the
        // actual id via the real escrow hold, as in M9.
        const realHold = escrow.hold;
        let seededHoldId = null;
        escrow.hold = (holdId, condition) => {
            if (!seededHoldId && String(holdId).startsWith('skill:')) {
                const seed = realHold(holdId, { amount: 5, agent: 'm10-other-agent' });
                assert(seed && seed.held === true, 'the colliding pre-hold was refused: ' + JSON.stringify(seed));
                seededHoldId = holdId;
            }
            return realHold(holdId, condition);
        };
        let out;
        try {
            out = await marketMod.buySkill(listed.listingId, 'm10-buyer', { agentId: 'm10-buyer', consentGiven: true });
        } finally {
            escrow.hold = realHold;
            if (seededHoldId) escrow.release(seededHoldId, { agent: 'm10-other-agent' });
        }
        assert(seededHoldId, 'buySkill did not attempt an escrow hold');
        assert(out && out.error, 'the buy was not refused: ' + JSON.stringify(out));
        assert(!/unknown/.test(out.error), 'the refusal still prints "unknown": ' + out.error);
        assert(/held_by_other_agent/.test(out.error), 'the refusal does not name the reason: ' + out.error);
        assert.strictEqual(out.code, 'E_SKILL_BUDGET', 'the refusal lost its typed code: ' + JSON.stringify(out));
    });

    // --------------------------------------------------------------- M11 ---
    // A budget refusal that is NOT plain insufficiency was reported as one:
    // escrow answered {allowed:false, reason:'unknown_workspace'} and the trade
    // said "Insufficient budget", which sends an operator to top up a wallet
    // that was never the problem.
    await pin('M11 a budget refusal names a reason that is not plain insufficiency', async () => {
        marketMod.clearState();
        budget('m11-buyer', 200);
        const listed = await marketMod.list(
            'service',
            { title: 'm11-listing', price: 5, seller: 'm11-seller' },
            { agentId: 'm11-seller', consentGiven: true }
        );
        const listingId = listed.id || listed.listingId || (listed.listing && listed.listing.id);
        assert(listingId, 'listing refused: ' + JSON.stringify(listed));
        const out = await marketMod.trade(listingId, 'm11-buyer', {
            agentId: 'm11-buyer', consentGiven: true, workspace: 'ghost-workspace'
        });
        assert(out && out.error, 'the trade was not refused: ' + JSON.stringify(out));
        assert(/unknown_workspace/.test(out.error), 'the refusal does not name the workspace fact: ' + out.error);
    });

    // -------------------------------------------------------------- M12 ---
    // Control: plain insufficiency keeps the exact message every existing pin
    // and operator reads (tests/market-debit asserts it verbatim), so M11 did
    // not turn a money answer into a diagnostic dump.
    await pin('M12 control: an empty wallet still answers exactly "Insufficient budget"', async () => {
        marketMod.clearState();
        const esc = escrow.create ? escrow.create() : new escrow.Escrow();
        if (esc.setBudget) esc.setBudget('m12-buyer', 0);
        const listed = await marketMod.list(
            'service',
            { title: 'm12-listing', price: 5, seller: 'm12-seller' },
            { agentId: 'm12-seller', consentGiven: true }
        );
        const listingId = listed.id || listed.listingId || (listed.listing && listed.listing.id);
        assert(listingId, 'listing refused: ' + JSON.stringify(listed));
        const out = await marketMod.trade(listingId, 'm12-buyer', { agentId: 'm12-buyer', consentGiven: true });
        assert.strictEqual(out && out.error, 'Insufficient budget', 'the plain refusal changed: ' + JSON.stringify(out));
    });

    console.log(`\n=== market escrow truth: ${passed} passed, ${failed} failed ===`);
    process.exit(failed ? 1 : 0);
}

main().catch((e) => {
    console.error('SUITE ERROR:', e && e.stack || e);
    process.exit(1);
});
