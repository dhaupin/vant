#!/usr/bin/env node
'use strict';
/**
 * Audit round 13 — the surfaces every earlier round named as "not walked".
 *
 * This round went at the large, quiet files: the universe state spine
 * (genesis-snapshot, scenario), the settlement/consensus money paths, the
 * remote/vector stores and the connector bodies. Most of them were already
 * hardened by the waves that shipped them (typed gates everywhere, escrow as
 * the real gate, `_stateFileFor` refusing a bad state-file name, `tape`
 * refusing a non-finite price, `restore` validating every file path through
 * vaf.validateSafePath). Three defects survived, all of them the house's
 * oldest shapes:
 *
 *   R13-1  FAIL-OPEN ON A DENIAL. runScenarioTask's quarantine gate read
 *          `trust.isQuarantined()` inside `catch (e) { isQ = false }` — a
 *          trust read that THREW (a denied or unreadable ledger) was
 *          indistinguishable from "this agent is fine", so the governance
 *          gate the block's own comment calls fail-closed waved every member
 *          through. The house posture is denied-not-absent (lib/state,
 *          genesis-snapshot, the scenario ledger two functions above).
 *
 *   R13-2  parseInt IS NOT A VALIDATOR. `_explicitInt` was
 *          `parseInt(raw, 10)` — a numeric PREFIX read as the whole value:
 *          '2abc' became 2, '1e3' became 1 (a caller asking for a
 *          1000-credit budget silently got one), '1.9' became 1. The helper
 *          was written to stop exactly this class ("caller garbage wearing a
 *          success mask", QC pass-202) one axis short.
 *
 *   R13-3  A SCORE THAT IS NaN. VectorStorage._cosineSimilarity looped over
 *          a.length and read b[i] past its end, so a document embedded under
 *          one embedder and queried under another (128-d hash fallback vs an
 *          N-d embedder) scored NaN — which sorts unpredictably and reaches
 *          the caller as a "score". The zero-vector guard caught only one of
 *          the two NaN sources. `options.topK || 5` was two defects in one
 *          expression: an explicit 0 became 5, and a negative k silently
 *          dropped the LAST row instead of the tail.
 *
 * Every pin is discriminating: revert lib/scenario.js or lib/storage/vector.js
 * and the finding-shaped pins fail (R13-2b/R13-3c are the no-over-reach
 * controls, which hold either way by design).
 *
 * Run: node tests/audit-round13-surface.test.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-r13-'));
process.chdir(TMP);
// The throwaway tree is the one under test: the scenario ledger, agents
// roster, escrow rows and vector fallback all resolve inside TMP.
delete process.env.VANT_BRAIN;

const scenarioMod = require(path.join(ROOT, 'lib', 'scenario'));
const stateStore = require(path.join(ROOT, 'lib', 'state-store'));
const canonical = require(path.join(ROOT, 'lib', 'state', 'canonical'));
const gs = require(path.join(ROOT, 'lib', 'state', 'genesis-snapshot'));
const { VectorStorage } = require(path.join(ROOT, 'lib', 'storage', 'vector'));

const LEDGER = 'state/r13-scenarios.json';

let passed = 0, failed = 0;
function pin(name, fn) {
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        console.log('  \u2717 ' + name + ': ' + String(e.message).split('\n')[0]);
    }
}
async function pinAsync(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        console.log('  \u2717 ' + name + ': ' + String(e.message).split('\n')[0]);
    }
}

/** Forge a crew ledger row the same shape assembleCrew writes. */
function forgeCrew(name, members, budget = 100) {
    const universeTag = gs.universeTag(undefined);
    const id = canonical.hash({ kind: 'universe-scenario', v: scenarioMod.SCENARIO_V, name, task: 'crew', universeTag });
    stateStore.persist({
        moduleName: 'scenario',
        stateFile: LEDGER,
        data: {
            scenarios: {
                [id]: {
                    kind: 'universe-scenario', v: scenarioMod.SCENARIO_V, scenario: name, phase: 'crew',
                    workspace: 'scenario-' + name, budget,
                    crew: members,
                    universeTag, assembledAt: Date.now()
                }
            }
        }
    });
    return id;
}

/** Gate doubles: only the CONTRACT matters (the scenario suite precedent). */
function makeStubs(trust) {
    let escrowTouched = false;
    const escrow = {
        checkQuota: () => ({ allowed: true }),
        hold: () => ({ held: true }),
        release: () => ({ released: true }),
        Escrow: class {
            canSpend(_agentId, _amount) {
                escrowTouched = true;
                return { allowed: true, reason: 'budget_available', available: 100 };
            }
            recordSpend() { return { recorded: true, spent: 1 }; }
            refund() { return { refunded: true }; }
        }
    };
    const ledgers = new Map();
    const consensus = {
        create: (topic, options) => {
            ledgers.set(topic, { topic, votes: {}, minQuorum: Math.max(2, options.minQuorum), status: 'open' });
            return { topic, status: 'open' };
        },
        vote: (topic, outcome, agentId) => {
            const l = ledgers.get(topic);
            if (!l) return { error: 'Vote not found' };
            l.votes[agentId] = { outcome };
            const total = Object.keys(l.votes).length;
            if (total < l.minQuorum) return { status: 'quorum' };
            l.status = 'passed'; l.winner = outcome;
            return { status: 'passed', winner: outcome, hash: 'tally-' + topic };
        },
        tally: (topic) => {
            const l = ledgers.get(topic);
            if (!l) return { error: 'Not found' };
            const total = Object.keys(l.votes).length;
            if (total < l.minQuorum) return { status: 'quorum', totalVotes: total };
            return { status: l.status, winner: l.winner, totalVotes: total, hash: 'tally-' + topic };
        }
    };
    const resolution = { logDelta: () => ({ ok: true }) };
    return {
        gates: { trust, escrow, consensus, resolution },
        escrowTouched: () => escrowTouched
    };
}

async function main() {
    console.log('=== audit-round13-surface: the quiet large files');

    // ---- R13-1: a DENIED trust read is not "not quarantined".
    await pinAsync('R13-1a a throwing trust read refuses the crew (fail-closed)', async () => {
        forgeCrew('r13-denied', [{ id: 'r13-a1', name: 'r13-a1', perm: 'lead' }, { id: 'r13-a2', name: 'r13-a2', perm: 'worker' }]);
        const stubs = makeStubs({
            isQuarantined() { throw new Error('trust ledger unreadable (E_STATE_READ)'); }
        });
        const r = await scenarioMod.runScenarioTask({ gates: stubs.gates, crew: 'r13-denied', task: 'do the thing', ledgerFile: LEDGER });
        assert.strictEqual(r.ok, false, 'a denied trust read let the task run (fail-open)');
        assert.strictEqual(r.code, 'E_SCENARIO_QUARANTINED',
            'a denied trust read answered ' + JSON.stringify(r.code) + ' instead of a quarantine refusal');
        assert.ok(Array.isArray(r.refusals) && r.refusals.some(x => x.stage === 'quarantine'),
            'the refusal was not recorded at the quarantine stage');
    });
    await pinAsync('R13-1b the escrow draw never runs behind a denied trust read', async () => {
        forgeCrew('r13-denied2', [{ id: 'r13-b1', name: 'r13-b1', perm: 'lead' }, { id: 'r13-b2', name: 'r13-b2', perm: 'worker' }]);
        const stubs = makeStubs({ isQuarantined() { throw new Error('denied'); } });
        await scenarioMod.runScenarioTask({ gates: stubs.gates, crew: 'r13-denied2', task: 'do the thing', ledgerFile: LEDGER });
        assert.strictEqual(stubs.escrowTouched(), false, 'escrow was touched behind a failed trust read');
    });
    // Control: a trust read that ANSWERS still gates exactly as before.
    await pinAsync('R13-1c (control) a clean trust read still admits the crew', async () => {
        forgeCrew('r13-clean', [{ id: 'r13-c1', name: 'r13-c1', perm: 'lead' }, { id: 'r13-c2', name: 'r13-c2', perm: 'worker' }]);
        const stubs = makeStubs({ isQuarantined: () => false });
        const r = await scenarioMod.runScenarioTask({ gates: stubs.gates, crew: 'r13-clean', task: 'do the thing', ledgerFile: LEDGER });
        assert.notStrictEqual(r.code, 'E_SCENARIO_QUARANTINED',
            'a healthy trust read was refused as quarantined (over-reach)');
    });

    // ---- R13-2: a numeric prefix is not a number.
    pin('R13-2a a garbage-prefixed integer refuses typed (E_SCENARIO_CREW)', () => {
        const r = scenarioMod.assembleCrew({ name: 'r13-garbage', agents: '2abc', ledgerFile: LEDGER });
        assert.strictEqual(r.ok, false, "'2abc' was accepted as a 2-agent crew");
        assert.strictEqual(r.code, 'E_SCENARIO_CREW');
    });
    pin('R13-2b (control) a clean numeric string passes the parse', () => {
        // The parse is what this pin grades: '2' must NOT be refused as garbage.
        // This posture cannot spawn a real crew (canSpawn is false without a
        // configured sandbox), so a clean value is expected to get PAST the
        // option gate and die at spawn — any code but E_SCENARIO_CREW proves it.
        const r = scenarioMod.assembleCrew({ name: 'r13-clean-crew', agents: '2', budget: '100', ledgerFile: LEDGER });
        assert.notStrictEqual(r.code, 'E_SCENARIO_CREW',
            'a clean numeric string was refused as garbage: ' + JSON.stringify(r));
        assert.notStrictEqual(r.code, 'E_SCENARIO_BUDGET',
            'a clean numeric budget string was refused as garbage: ' + JSON.stringify(r));
    });

    // ---- R13-3: a score is a number or it is 0.
    pin('R13-3a a dimension mismatch scores 0, never NaN', () => {
        const v = new VectorStorage();
        // A document embedded under a 4-dim embedder, queried by the 128-dim
        // hash fallback: the exact shape an embedder swap leaves behind.
        v._data.set('doc', { text: 'doc', metadata: {}, vector: [1, 0, 0, 0] });
        const hits = v.search('anything');
        assert.strictEqual(hits.length, 1);
        assert.ok(Number.isFinite(hits[0].score), 'score was ' + String(hits[0].score) + ' (NaN poisons the sort)');
        assert.strictEqual(hits[0].score, 0);
    });
    pin('R13-3b topK 0 returns no rows (it used to fall back to 5)', () => {
        const v = new VectorStorage();
        v.add('a', 'alpha');
        v.add('b', 'beta');
        const hits = v.search('alpha', { topK: 0 });
        assert.strictEqual(hits.length, 0, 'an explicit topK 0 returned ' + hits.length + ' rows');
    });
    pin('R13-3c topK negative refuses typed instead of truncating the tail', () => {
        const v = new VectorStorage();
        v.add('a', 'alpha');
        assert.throws(() => v.search('alpha', { topK: -1 }), (e) => /topK/.test(String(e.message)));
    });
    pin('R13-3d (control) the default window is still 5', () => {
        const v = new VectorStorage();
        for (let i = 0; i < 9; i++) v.add('d' + i, 'text ' + i);
        assert.strictEqual(v.search('text').length, 5);
    });

    console.log(`\n=== audit-round13-surface: ${passed} passed, ${failed} failed ===`);
    process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => {
    console.error('audit-round13-surface crashed:', e && e.stack || e);
    process.exit(1);
});
