#!/usr/bin/env node
/**
 * ISO 9001 evidence capability, exercised through the carrier system.
 *
 * A QMS asks for three things software can actually give: a DEFINED PROCESS
 * executed in order, a RECORD that proves what happened, and a CONTROLLED
 * refusal when it did not. The carrier system already models exactly that
 * (template = bill of stations, records = dated per-stage verdicts, typed
 * refusal = nonconformity), so this suite walks the clauses against it.
 *
 * It does NOT claim certification — ISO 9001 certifies an organization, not a
 * library. It pins which clauses have a mechanical evidence path and shows
 * the evidence.
 *
 * Run: node tests/iso9001-carriers.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const { runBin } = require('./_child');
require('./scratch-brain').scratchBrain('iso9001-' + Date.now().toString(36));
require(path.join(ROOT, 'lib', 'sandbox')).defaultSandbox.setCapabilities({
    canRead: true, canWrite: true, canNetwork: true, canExec: true
});
// The map a reviewer reads. scripts/conformance-registry.js checks the other
// direction, and this suite refuses to run a clause the registry does not list.
const registry = JSON.parse(fs.readFileSync(path.join(ROOT, 'labs', 'conformance', 'iso9001.json'), 'utf8'));
const travel = require(path.join(ROOT, 'lib', 'traveler'));
const carriers = require(path.join(ROOT, 'lib', 'carriers'));

let passed = 0, failed = 0;
const matrix = [];
function clause(id, title, fn) {
    return Promise.resolve()
        .then(fn)
        .then((evidence) => {
            passed++;
            matrix.push({ clause: id, title, verdict: 'EVIDENCED', evidence });
            console.log('  \u2713 ' + id + ' ' + title);
        })
        .catch((e) => {
            failed++;
            matrix.push({ clause: id, title, verdict: 'GAP', evidence: e.message.split('\n')[0] });
            console.log('  \u2717 ' + id + ' ' + title + ': ' + e.message.split('\n')[0]);
        });
}

// `slots` is what enters the content address; `now` makes the birth
// timestamp explicit so identity pins are laws, not millisecond races.
const mint = (lot) => travel.mint({ from: 'origin_vant', slots: { lot }, now: 1796180000000 + lot.length });

(async () => {
    console.log('\n\ud83d\udccb ISO 9001 evidence matrix (carrier system)\n');

    await clause('4.4 / 8.5.1', 'the process is a defined, ordered sequence', () => {
        const stations = [{ by: 'dock_hand' }, { by: 'weigh_team', op: 'inspect' }];
        const template = [{ by: 'dock_hand' }, { by: 'weigh_team', op: 'inspect' }];
        const ok = carriers.carry(mint('P-1'), { stations, template });
        assert.strictEqual(ok.ok, true, 'the documented sequence runs');
        // A deviation is refused as a typed nonconformity, not silently accepted.
        assert.throws(
            () => carriers.carry(mint('P-2'), { stations: [{ by: 'dock_hand' }, { by: 'stow_crew' }], template }),
            (e) => e.code === carriers.CODES.TEMPLATE);
        return 'ordered template enforced; reordering refuses ' + carriers.CODES.TEMPLATE;
    });

    await clause('7.5.2', 'documented information is identified and unaltered in transit', () => {
        const t = mint('P-3');
        const art = carriers.encode(t, 'json');
        const back = carriers.decode('json', art);
        const pkt = back.traveler || back;
        assert.strictEqual(pkt.id, t.id, 'the content address survives the carrier');
        // Identity is derived from content + its ledger: same content at the
        // same ts is the SAME address (idempotent), and a different document
        // at the same ts is a different address.
        assert.strictEqual(travel.mint({ from: 'origin_vant', slots: { lot: 'P-3' }, now: 1796180000003 }).id, t.id,
            'same content + same ledger = same address');
        assert.notStrictEqual(travel.mint({ from: 'origin_vant', slots: { lot: 'P-3-other' }, now: 1796180000003 }).id, t.id,
            'a different document derives a different identity');
        // A caller's `body` must not be silently dropped: it folds into slots
        // and therefore enters the address (it used to vanish).
        const withBody = travel.mint({ from: 'origin_vant', body: { lot: 'B-1' }, now: 1796180000003 });
        assert.deepStrictEqual(withBody.slots, { body: { lot: 'B-1' } }, 'body lands in the packet');
        assert.notStrictEqual(withBody.id, travel.mint({ from: 'origin_vant', body: { lot: 'B-2' }, now: 1796180000003 }).id,
            'a different body is a different document');
        return 'content-addressed id survives encode/decode; identity is derived, not assigned';
    });

    await clause('7.5.3', 'records are retrievable and loss is detectable', () => {
        const t = mint('P-4');
        const rep = carriers.carry(t, { stations: [{ by: 'dock_hand' }, { by: 'weigh_team' }] });
        assert.strictEqual(rep.walk.ok, true, 'the full ledger walks clean');
        // Drop the middle landing: the walk must NAME the gap, never repair it.
        const lossy = carriers.replay([t].concat(rep.route.slice(1)));
        assert.strictEqual(lossy.ok, false, 'a missing landing is not certified');
        assert.ok(lossy.gaps.length >= 1 && lossy.gaps[0].missing.includes(2), 'the gap names the missing seq');
        return 'full ledger walks clean; a missing landing is reported as gap ' + JSON.stringify(lossy.gaps[0].missing);
    });

    await clause('8.6', 'release requires the authorized sign-off', () => {
        const rep = carriers.carry(mint('P-5'), {
            stations: [{ by: 'dock_hand' }, { by: 'weigh_team' }],
            template: [{ by: 'dock_hand' }, { by: 'weigh_team', record: 'required' }]
        });
        // The required countersign is present here, so the letter is built.
        assert.strictEqual(rep.built, true, 'a satisfied bill builds');
        const noSign = carriers.carry(mint('P-6'), {
            stations: [{ by: 'dock_hand' }, { by: 'weigh_team', privileged: true }],
            template: [{ op: '*' }, { by: 'weigh_team', record: 'required' }]
        });
        assert.strictEqual(noSign.built, false, 'an unsigned release is not built');
        assert.deepStrictEqual(noSign.unbuiltRecords, [2], 'the unsigned station is named');
        return 'required countersigns gate the build; unbuilt stations are named';
    });

    await clause('5.3 / 7.5.2', 'privileged activity needs authorization — and can get it', () => {
        const denied = carriers.carry(mint('P-7'), { stations: [{ by: 'dock_hand' }, { by: 'weigh_team', privileged: true }] });
        assert.strictEqual(denied.ok, false, 'a privileged hop without approval is refused');
        assert.strictEqual(denied.refused.stage, 2, 'the refusal names its stage');
        assert.ok(/approval/.test(denied.refused.error), 'the refusal explains the missing authorization');

        // The authorized path must be REACHABLE in the default posture: mint an
        // approval for the traveler family, present it, and the hop lands.
        const appr = travel.approvalForRoute(null, 'traveler carry', 'ISO release sign-off');
        assert.ok(appr.approvalId, 'the default posture mints an approval id for `traveler *`');
        const allowed = carriers.carry(mint('P-7b'), {
            stations: [{ by: 'dock_hand' }, { by: 'weigh_team', privileged: true, approvalId: appr.approvalId }]
        });
        assert.strictEqual(allowed.ok, true, 'the authorized hop lands: ' + JSON.stringify(allowed.refused));
        assert.strictEqual(allowed.built, true);

        // ...and it burns: the same approval cannot release a second letter.
        const replay = carriers.carry(mint('P-7c'), {
            stations: [{ by: 'dock_hand' }, { by: 'weigh_team', privileged: true, approvalId: appr.approvalId }]
        });
        assert.strictEqual(replay.ok, false, 'the approval is single-use');
        return 'refused without approval (' + denied.refused.code + '), lands with one, burns on reuse';
    });

    await clause('8.7', 'nonconformity is contained and recorded', () => {
        const rep = carriers.carry(mint('P-8'), { stations: [{ by: 'dock_hand' }, { by: 'weigh_team', privileged: true }] });
        const row = rep.records.find((r) => r.stage === rep.refused.stage);
        assert.ok(row, 'the refused stage has a record row');
        assert.strictEqual(row.verdict, rep.refused.code, 'the verdict IS the typed refusal');
        assert.ok(Number.isFinite(row.at), 'the nonconformity is dated');
        assert.strictEqual(rep.records.filter((r) => r.verdict === 'pass').length, 1, 'the clean stage stays pass');
        return 'refusal recorded at stage ' + row.stage + ' with verdict ' + row.verdict + ' at ' + new Date(row.at).toISOString();
    });

    await clause('9.1', 'monitoring and measurement produce evidence', () => {
        const seed = mint('P-9');
        const rep = carriers.carry(seed, { stations: [{ by: 'dock_hand' }, { by: 'weigh_team' }, { by: 'stow_crew' }] });
        const refs = rep.records.map((r) => r.receiptRef);
        assert.strictEqual(new Set(refs).size, refs.length, 'one receipt per stage, no collisions');
        assert.ok(refs.every((r) => r.startsWith(seed.id + ':')), 'every receipt anchors to the letter');
        assert.ok(rep.records.every((r) => Number.isFinite(r.at)), 'every stage is measured in time');
        return rep.records.length + ' receipts, unique and anchored to ' + seed.id.slice(0, 12) + '\u2026';
    });

    await clause('10.2', 'a nonconformity reproduces (corrective-action evidence)', () => {
        const run = () => carriers.carry(mint('P-10'), { stations: [{ by: 'a' }, { by: 'b', privileged: true }] });
        const a = run(), b = run();
        assert.strictEqual(a.refused.code, b.refused.code, 'the same deviation refuses the same way');
        assert.strictEqual(a.refused.stage, b.refused.stage, 'at the same stage');
        return 'same deviation \u2192 same typed refusal (' + a.refused.code + ' @ stage ' + a.refused.stage + ')';
    });

    // 8.5.2 RETENTION — the prd table names "brain-scoped pin ledger +
    // per-id body files"; the auditor's copy must NAME the retained artifact
    // it is evidence OF, and a retention period. auditReport() today emits
    // neither (it works from the in-memory packet, not the retained store),
    // so this pin is RED by design until the copy carries the evidence.
    await clause('8.5.2 retention', 'the auditor\'s copy names the retained artifacts and a retention period', () => {
        const t = mint('R-1');
        const saved = travel.persist(t);
        assert.strictEqual(saved.ok, true, 'persist failed: ' + JSON.stringify(saved));
        const report = travel.auditReport(t);
        const missing = [];
        if (!report.includes('traveler-ledger.json') && !report.includes('state/travelers/')) {
            missing.push('retained artifact path (state/traveler-ledger.json / state/travelers/<id>.json / .sha256 pin)');
        }
        if (!/retention/i.test(report)) missing.push('retention period');
        assert.deepStrictEqual(missing, [], 'the auditor\'s copy names no ' + missing.join(' and '));
        return 'audit copy names the retained artifact path + retention period';
    });

    // 8.5.2 AUDITOR ACCESS — the CLI usage line promises `audit <id|latest>`,
    // but `audit` loads the session pointer and IGNORES the id. Remove the
    // pointer and a retained id cannot be audited at all (the MCP door
    // resolves by id; the CLI does not). RED by design until the CLI resolves
    // the id it is handed.
    await clause('8.5.2 auditor access', 'bin/traveler.js audit <id> resolves a retained id, not just the session file', async () => {
        const t = mint('A-1');
        const saved = travel.persist(t);
        assert.strictEqual(saved.ok, true, 'persist failed: ' + JSON.stringify(saved));
        const cur = path.join(path.dirname(travel._ledgerPath()), 'traveler-current.json');
        try { fs.rmSync(cur, { force: true }); } catch (e) { /* absent */ }
        let out = '';
        try {
            out = await runBin(path.join(ROOT, 'bin', 'traveler.js'), ['audit', t.id], { timeoutMs: 30000 });
        } catch (e) {
            out = String(e.stdout || '') + String(e.stderr || '');
        }
        assert.ok(out.includes('TRAVELER TRACEABILITY RECORD') && out.includes(t.id),
            'audit <id> did not resolve the retained address (it audits only traveler-current.json): ' + out.trim().slice(0, 200));
        return 'audit <id> resolved the retained packet by its address';
    });

    console.log('\n  clause            verdict     evidence');
    // The clause list lives in labs/conformance/iso9001.json, not in this file:
    // the registry is the map a reviewer reads, and this suite must walk every
    // row it lists (and no row it does not). A row with no walk, or a walk with
    // no row, fails here instead of drifting silently.
    const walked = matrix.map((r) => r.clause).sort();
    const listed = registry.clauses.map((r) => r.clause).sort();
    const drift = walked.filter((id) => !listed.includes(id)).concat(listed.filter((id) => !walked.includes(id)));
    if (drift.length) {
        failed++;
        console.log('  \u2717 the walked clauses and labs/conformance/iso9001.json disagree: ' + drift.join(', '));
    } else {
        passed++;
        console.log('  \u2713 ' + walked.length + ' walked clauses match labs/conformance/iso9001.json');
    }
    console.log('  ' + '-'.repeat(96));
    for (const r of matrix) {
        console.log('  ' + (r.clause + '              ').slice(0, 17) + (r.verdict + '      ').slice(0, 12) + String(r.evidence).slice(0, 64));
    }
    console.log('\n  NOTE: ISO 9001 certifies an ORGANIZATION. This matrix shows which clauses have a');
    console.log('        mechanical evidence path in the carrier system \u2014 not a certificate.\n');
    console.log('=== ISO 9001 evidence: ' + passed + ' evidenced, ' + failed + ' gap ===\n');
    process.exit(failed ? 1 : 0);
})();
