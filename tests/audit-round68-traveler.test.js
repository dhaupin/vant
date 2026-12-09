#!/usr/bin/env node
/**
 * Round 68 - `lib/traveler.js` read a damaged pin ledger as an empty one.
 *
 * Every ledger reader wrapped its parse in `catch (e) { /* fresh *\/ }`:
 *
 *   persist()   -> wrote ONE row over the whole file and answered { ok: true }
 *   status()    -> answered seen:false  (a job that HAD landed read as never seen)
 *   lineage()   -> answered empty:true
 *   loadById()  -> answered null, and the door turned that into "not found"
 *
 * Absence (ENOENT) is a fresh ledger. Damage is not. Several probes also
 * carried a fail-open: `_can()` handed the gate whatever
 * `sandbox.defaultSandbox || sandbox` answered (so a partial export rode as an
 * explicit override and allowed), answered ALLOW when its own body threw, and
 * read `verdict.allowed !== false`, so an absent verdict passed.
 *
 * Which pins are discriminating (fail on the pre-fix tree): T1 T2 T3 T4 T5 T6 T7.
 * Controls that pass in BOTH trees: T8 (healthy ledger), T9 (absent ledger is
 * still fresh), T10 (a marker-less but well-formed legacy ledger still appends).
 *
 * Run: node tests/audit-round68-traveler.test.js
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const results = { passed: 0, failed: 0 };

function check(name, cond, detail) {
    if (cond) {
        results.passed++;
        console.log('  \u2713 ' + name);
    } else {
        results.failed++;
        console.log('  \u2717 ' + name + (detail ? ': ' + detail : ''));
    }
}

let seq = 0;
function runChild(body) {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'r68-traveler-' + (seq++) + '-'));
    const r = spawnSync(process.execPath, ['-e', body], {
        cwd,
        encoding: 'utf8',
        timeout: 30000,
        env: {
            ...process.env,
            VANT_BRAIN: '',
            VANT_GATE_QUIET: '1',
            VANT_TMP_ROOT: path.join(cwd, 'tmp-space'),
            LANG: 'C'
        }
    });
    fs.rmSync(cwd, { recursive: true, force: true });
    const m = /RESULT (\{.*\})/.exec(String(r.stdout || ''));
    if (!m) return { error: 'child: ' + String(r.stdout || '').slice(-300) + ' ' + String(r.stderr || '').slice(0, 300) };
    return JSON.parse(m[1]);
}

// Every child re-reads the real module; the ledger lives under its own temp cwd.
const prelude = `
    const ROOT = ${JSON.stringify(ROOT)};
    const fs = require('fs');
    const path = require('path');
    const T = require(path.join(ROOT, 'lib', 'traveler.js'));
    const out = {};
    const say = () => console.log('RESULT ' + JSON.stringify(out));
    const t = () => T.mint({ from: 'station-a', slots: { title: 'round 68' }, now: 1700000000000 });
`;

function corruptLedgerChild(tail, corruptText) {
    return prelude + `
    const p = T._ledgerPath();
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const DAMAGED = ${JSON.stringify(corruptText)};
    fs.writeFileSync(p, DAMAGED);
    const packet = t();
    ${tail}
    out.bytesBefore = DAMAGED.length;
    out.bytesAfter = fs.readFileSync(p, 'utf8').length;
    out.bodyLanded = fs.existsSync(path.join(path.dirname(p), 'travelers', packet.id + '.json'));
    say();
`;
}

console.log('\n\ud83e\uddf3 THE TRAVELER LEDGER IS NOT EMPTY WHEN IT IS DAMAGED\n');

// ---- T1: persist over a torn ledger ---------------------------------------
{
    const o = runChild(corruptLedgerChild(`
    try { out.persist = T.persist(packet).ok === true; } catch (e) { out.persistErr = e.code; out.persistMsg = e.message; }
    `, '{"kind":"vant-protocol-state","travelers":[{"id":"deadbeef"'));
    if (o.error) check('T1 persist refuses a torn ledger', false, o.error);
    else check('T1 persist refuses a torn ledger instead of overwriting it',
        o.persistErr === 'E_TRAVELER_LEDGER' && o.bytesAfter === o.bytesBefore && o.bodyLanded === false,
        JSON.stringify(o));
}

// ---- T2: persist over a foreign store -------------------------------------
{
    const o = runChild(corruptLedgerChild(`
    try { out.persist = T.persist(packet).ok === true; } catch (e) { out.persistErr = e.code; }
    `, '{"kind":"some-other-store","rows":[]}'));
    if (o.error) check('T2 persist refuses a foreign store', false, o.error);
    else check('T2 persist refuses a foreign store instead of rewriting it',
        o.persistErr === 'E_TRAVELER_LEDGER' && o.bytesAfter === o.bytesBefore,
        JSON.stringify(o));
}

// ---- T3: status over a torn ledger ----------------------------------------
{
    const o = runChild(corruptLedgerChild(`
    try { out.seen = T.status(packet).seen; } catch (e) { out.statusErr = e.code; }
    `, '{"kind":"vant-protocol-state","travelers":[{"id":"deadbeef"'));
    if (o.error) check('T3 status refuses a torn ledger', false, o.error);
    else check('T3 status names the damage instead of answering seen:false',
        o.statusErr === 'E_TRAVELER_LEDGER', JSON.stringify(o));
}

// ---- T4: lineage over a torn ledger ---------------------------------------
{
    const o = runChild(corruptLedgerChild(`
    try { out.empty = T.lineage(packet).empty; } catch (e) { out.lineageErr = e.code; }
    `, '{"kind":"vant-protocol-state","travelers":[{"id":"deadbeef"'));
    if (o.error) check('T4 lineage refuses a torn ledger', false, o.error);
    else check('T4 lineage names the damage instead of answering empty:true',
        o.lineageErr === 'E_TRAVELER_LEDGER', JSON.stringify(o));
}

// ---- T5: loadById over a torn ledger --------------------------------------
{
    const o = runChild(corruptLedgerChild(`
    try { out.loaded = T.loadById(packet.id); } catch (e) { out.loadErr = e.code; }
    `, '{"kind":"vant-protocol-state","travelers":[{"id":"deadbeef"'));
    if (o.error) check('T5 loadById refuses a torn ledger', false, o.error);
    else check('T5 loadById names the damage instead of answering null (the door called that "not found")',
        o.loadErr === 'E_TRAVELER_LEDGER', JSON.stringify(o));
}

// ---- T6/T7: the capability verdict --------------------------------------
const gateChild = (stub) => prelude + `
    const gate = require(path.join(ROOT, 'lib', 'gate.js'));
    gate.checkCapability = ${stub};
    const p = T._ledgerPath();
    const packet = t();
    try { out.persist = T.persist(packet).ok === true; } catch (e) { out.persistErr = e.code; }
    out.ledgerExists = fs.existsSync(p);
    say();
`;
{
    const o = runChild(gateChild(`() => { throw new Error('gate unavailable (pin)'); }`));
    if (o.error) check('T6 a gate that cannot answer refuses the write', false, o.error);
    else check('T6 a gate that cannot answer refuses the write (no silent allow)',
        o.persistErr === 'E_TRAVELER_STEP' && o.ledgerExists === false, JSON.stringify(o));
}
{
    const o = runChild(gateChild(`() => ({})`));
    if (o.error) check('T7 an absent verdict is not a pass', false, o.error);
    else check('T7 an absent verdict ({}) is not a pass',
        o.persistErr === 'E_TRAVELER_STEP' && o.ledgerExists === false, JSON.stringify(o));
}

// ---- T8: CONTROL - a healthy ledger still works ---------------------------
{
    const o = runChild(prelude + `
    const p = T._ledgerPath();
    const packet = t();
    out.persist = T.persist(packet).ok === true;
    out.seen = T.status(packet).seen;
    out.lineageRows = T.lineage(packet).rows.length;
    out.loaded = T.loadById(packet.id) ? T.loadById(packet.id).id === packet.id : false;
    say();
`);
    if (o.error) check('T8 healthy ledger still works', false, o.error);
    else check('T8 CONTROL: persist, status, lineage and loadById agree on a healthy ledger',
        o.persist === true && o.seen === true && o.lineageRows === 1 && o.loaded === true,
        JSON.stringify(o));
}

// ---- T9: CONTROL - an absent ledger is still fresh ------------------------
{
    const o = runChild(prelude + `
    const packet = t();
    out.seen = T.status(packet).seen;
    out.empty = T.lineage(packet).empty;
    out.loaded = T.loadById(packet.id);
    out.persist = T.persist(packet).ok === true;
    say();
`);
    if (o.error) check('T9 absent ledger is still fresh', false, o.error);
    else check('T9 CONTROL: no ledger means seen:false, empty:true, null, and persist succeeds',
        o.seen === false && o.empty === true && o.loaded === null && o.persist === true,
        JSON.stringify(o));
}

// ---- T10: CONTROL - a marker-less but well-formed legacy ledger -----------
{
    const o = runChild(prelude + `
    const p = T._ledgerPath();
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify({ travelers: [] }));
    const packet = t();
    out.persist = T.persist(packet).ok === true;
    out.seen = T.status(packet).seen;
    say();
`);
    if (o.error) check('T10 legacy ledger still appends', false, o.error);
    else check('T10 CONTROL: a marker-less but well-formed ledger still appends',
        o.persist === true && o.seen === true, JSON.stringify(o));
}

console.log(`\n${results.passed} passed, ${results.failed} failed`);
process.exit(results.failed ? 1 : 0);
