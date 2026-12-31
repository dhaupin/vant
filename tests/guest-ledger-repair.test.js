'use strict';
/**
 * A corrupt guest roster refused every change and named no way out.
 *
 * Measured cause: the shipped `models/public/vant/boot/*.svg` stone restores a
 * 100 000-byte truncated `.guests.json` on a fresh install, so `vant guest
 * issue` answered E_GUESTS_LEDGER_CORRUPT with "refusing to replace it with an
 * empty roster" and stopped - the pod-token lane the dashboard's own no-API
 * notice points at was unreachable until a human deleted a file.
 *
 * T1280-VANT-HDNQN. Pins:
 *   R1  a corrupt roster is repairable: evidence byte-identical, roster empty, issue() works after
 *   R2  a VALID roster is never touched (a repair is not a quiet wipe)   [control]
 *   R3  an absent roster reports "nothing to repair"                     [control]
 *   R4  the reader's refusal now names `vant guest repair --yes`
 *   R5  the CLI: a plan without --yes changes nothing; --yes repairs and exits 0
 *   R6  `vant guest repair` on a healthy roster exits 0 and keeps the guests  [control]
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const BRAIN = 'r1280-' + process.pid;

let passed = 0; const failures = [];
async function pin(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failures.push([name, e]); console.log('  ✗ ' + name + '\n      ' + (e && e.message)); }
}

function brainDir() { return path.join(ROOT, 'models', 'private', BRAIN); }
function ledgerPath() { return path.join(brainDir(), '.guests.json'); }
function wipe() { fs.rmSync(brainDir(), { recursive: true, force: true }); }

/** The measured shape: valid JSON that stops mid-row at exactly 100000 bytes. */
function writeTruncatedRoster() {
  fs.mkdirSync(brainDir(), { recursive: true });
  const head = '{\n  "guests": [\n    {\n      "id": "35bed99d99b586f140",\n      "name": "pin-h5-guest",\n      "role": "human",\n';
  const filler = head + '      "note": "' + 'x'.repeat(100000) + '"\n    }\n  ]\n}';
  const truncated = filler.slice(0, 100000);
  fs.writeFileSync(ledgerPath(), truncated, { mode: 0o600 });
  return truncated;
}

function cli(argv) {
  return spawnSync(process.execPath, [path.join(ROOT, 'bin', 'guest.js'), ...argv], {
    cwd: ROOT,
    timeout: 60000,
    encoding: 'utf8',
    env: { ...process.env, VANT_BRAIN: BRAIN, VANT_GATE_STRICT: '0', VANT_LOG_LEVEL: 'error' },
  });
}

(async () => {
  const guests = require('../lib/guests');

  await pin('R1 a corrupt roster repairs: evidence kept byte-for-byte, roster empty, issue() works after', () => {
    wipe();
    const bytes = writeTruncatedRoster();
    const plan = guests.repairLedger({ brain: BRAIN });
    assert.strictEqual(plan.repaired, true, 'a corrupt roster must be repairable');
    assert.match(plan.reason, /invalid JSON/);
    assert.ok(plan.evidence && fs.existsSync(plan.evidence), 'the evidence copy must exist');
    assert.strictEqual(fs.readFileSync(plan.evidence, 'utf8'), bytes, 'the evidence copy must be byte-identical');
    const onDisk = JSON.parse(fs.readFileSync(ledgerPath(), 'utf8'));
    assert.deepStrictEqual(onDisk.guests, [], 'the repaired roster must be empty');
    const issued = guests.issue('after-repair-' + process.pid, { brain: BRAIN, role: 'human' });
    assert.ok(issued.token.startsWith('vguest_'), 'a guest can be issued after the repair');
    assert.strictEqual(guests.list({ brain: BRAIN }).length, 1);
  });

  await pin('R2 a valid roster is never touched (control)', () => {
    // Hand-write the healthy roster: going through issue() here would depend on
    // the module's mtime cache state left by the pin above, which is not the
    // property under test.
    wipe();
    fs.mkdirSync(brainDir(), { recursive: true });
    fs.writeFileSync(ledgerPath(), JSON.stringify({
      guests: [{ id: 'keep1', name: 'keeper', role: 'human', tokenHash: 'x'.repeat(64), createdAt: 1 }],
      pendingPairing: null,
    }, null, 2), { mode: 0o600 });
    const before = fs.readFileSync(ledgerPath());
    const plan = guests.repairLedger({ brain: BRAIN });
    assert.strictEqual(plan.repaired, false, 'a healthy roster must not be replaced');
    assert.strictEqual(plan.reason, 'intact');
    assert.strictEqual(plan.guests, 1);
    assert.deepStrictEqual(fs.readFileSync(ledgerPath()), before, 'the bytes must be untouched');
  });

  await pin('R3 an absent roster reports nothing to repair (control)', () => {
    wipe();
    const plan = guests.repairLedger({ brain: BRAIN });
    assert.strictEqual(plan.repaired, false);
    assert.strictEqual(plan.reason, 'absent');
    assert.strictEqual(fs.existsSync(ledgerPath()), false, 'a repair must not create a roster that was not there');
  });

  await pin('R4 the reader refusal names the hatch', () => {
    wipe();
    writeTruncatedRoster();
    let err = null;
    try { guests.list({ brain: BRAIN }); } catch (e) { err = e; }
    assert.ok(err, 'a corrupt roster must refuse');
    assert.strictEqual(err.code, 'E_GUESTS_LEDGER_CORRUPT');
    assert.match(err.message, /vant guest repair --yes/, 'the refusal must name the command that fixes it');
  });

  await pin('R5 the CLI plans first: no --yes changes nothing, --yes repairs and exits 0', () => {
    wipe();
    const bytes = writeTruncatedRoster();
    const plan = cli(['repair']);
    assert.strictEqual(plan.status, 0, 'a plan is a successful request: ' + (plan.stderr || ''));
    assert.match(plan.stdout, /PLAN \(nothing changed yet\)/);
    assert.strictEqual(fs.readFileSync(ledgerPath(), 'utf8'), bytes, 'a plan must not touch the roster');
    const done = cli(['repair', '--yes']);
    assert.strictEqual(done.status, 0, 'a repair with evidence must exit 0: ' + (done.stderr || ''));
    assert.match(done.stdout, /Repaired the guest roster/);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(ledgerPath(), 'utf8')).guests, []);
  });

  await pin('R7 repeated refusals and repairs share ONE evidence copy', () => {
    wipe();
    const bytes = writeTruncatedRoster();
    const first = (() => { try { guests.list({ brain: BRAIN }); } catch (e) { return e; } })();
    const second = (() => { try { guests.list({ brain: BRAIN }); } catch (e) { return e; } })();
    const repaired = guests.repairLedger({ brain: BRAIN });
    const copies = fs.readdirSync(brainDir()).filter((n) => n.includes('.corrupt-'));
    assert.strictEqual(copies.length, 1, 'one corrupt roster earns one evidence copy, not one per attempt');
    assert.ok(first && /kept at (\S+)/.test(first.message));
    const named = first.message.match(/kept at (\S+)/)[1];
    assert.strictEqual(second.message.match(/kept at (\S+)/)[1], named, 'a repeat refusal names the same copy');
    assert.strictEqual(repaired.evidence, named, 'the repair reuses the copy the reader wrote');
    assert.strictEqual(fs.readFileSync(named, 'utf8'), bytes);
  });

  await pin('R6 the CLI on a healthy roster exits 0 and keeps the guests (control)', () => {
    wipe();
    const ok = cli(['issue', '--name', 'cli-keeper-' + process.pid, '--role', 'human']);
    assert.strictEqual(ok.status, 0, ok.stderr);
    const rep = cli(['repair', '--yes']);
    assert.strictEqual(rep.status, 0, rep.stderr);
    assert.match(rep.stdout, /nothing to repair/);
    const roster = JSON.parse(fs.readFileSync(ledgerPath(), 'utf8'));
    assert.strictEqual(roster.guests.length, 1, 'a healthy roster keeps its guests');
  });

  wipe();
  console.log('\n' + (failures.length ? '✗ ' : '✓ ') + passed + ' passed, ' + failures.length + ' failed');
  process.exit(failures.length ? 1 : 0);
})().catch((e) => {
  wipe();
  console.error('SUITE ERROR:', e && e.stack || e);
  process.exit(1);
});
