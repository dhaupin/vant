#!/usr/bin/env node
/**
 * Fault injection (vant#650)
 *
 * THE GAP: the suite tested logic, not failure modes. A full disk, an I/O error,
 * a DNS failure and a clock jump are exactly the conditions where "fail closed"
 * is either true or decorative, and every fail-open bug in this tree's history
 * lived on an error path.
 *
 * THE HARNESS: `tests/_fault.js` is spawned once per scenario, so each fault
 * meets a fresh require cache and a fresh temp cwd. It injects at a seam a test
 * can reach without root:
 *
 *   ENOSPC / EIO   a module-level `fs` stub that throws for ONE path shape
 *                  (the temp a writer must use) and passes every other call
 *                  through to the real `fs`
 *   clock jump     the guard's own clock source (`lib/clock` exports patched
 *                  in the child; `lib/clock-guard.js` is not modified)
 *   DNS failure    `dns.lookup` (and, for the wall, `dns.resolve4/6`) stubbed
 *                  to answer ENOTFOUND for one hostname
 *
 * EVERY FAULT HAS A CONTROL: the same call with `inject === false` must succeed
 * and answer the good value. A harness that always fails cannot pass these.
 *
 * THE VERDICTS, stated honestly (measured 2026-12-12):
 *
 *   F1 ENOSPC on a state write      PASS  persist false + persistMergedResult
 *                                         names `write-failed` with the disk
 *                                         code; the previous file is byte-
 *                                         identical afterwards
 *   F2 EIO on a state read          PASS  refuses; never answers "fresh
 *                                         install". FINDING F2c: the error is a
 *                                         RAW `EIO` Error, not the module's
 *                                         typed `E_STATE_READ` (that code covers
 *                                         a capability denial only)
 *   F3 EIO on the rename            PASS  the final file keeps its old bytes;
 *                                         no file holds a truncated payload.
 *                                         The storage chain also removes the
 *                                         temp it stranded, and the WAL does
 *                                         not replay the failed write
 *   F4 ENOSPC on the audit ledger   PASS  log() refuses (throws), the retained
 *                                         rows still parse, the second row is
 *                                         absent, `verify()` stays valid.
 *                                         FINDING F4c: the throw is a raw
 *                                         ENOSPC Error, not a VantError
 *   F5 a 10s wall-clock step        PASS  `withinWindow` and `isBefore` both
 *                                         refuse `E_CLOCK_UNTRUSTED`
 *   F6 DNS NXDOMAIN mid-fetch       PASS  no silent success. FINDING F6c: the
 *                                         failure is a raw `ENOTFOUND` Error,
 *                                         not the module's `NETWORK_BLOCKED`
 *   F6b DNS-SERVER failure          PASS  the SSRF wall still holds: the dial's
 *                                         own lookup refuses the internal address
 *                                         (NETWORK_BLOCKED / dns-rebinding)
 *
 * A FINDING pin asserts the CURRENT behaviour and is labelled, because the
 * harness does not change product code: the parent files each one.
 *
 * HOW TO ADD A FAULT FOR A NEW MODULE: see the header of `tests/_fault.js`.
 * Add a mode there, add its control arm, and add one pin here that states the
 * verdict (typed refusal, previous state intact, no silent success).
 *
 * Run: node tests/fault-injection.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const CHILD = path.join(__dirname, '_fault.js');
const CHILD_TIMEOUT_MS = 25000;
const results = { passed: 0, failed: 0 };
const roots = [];

function report(name, ok, err) {
    if (ok) { results.passed++; console.log('  ✓ ' + name); }
    else { results.failed++; console.log('  ✗ ' + name + ': ' + (err === undefined ? 'assertion failed' : err)); }
}

/** One scenario in its own child, its own temp cwd, its own require cache. */
function run(mode, inject) {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-fault-'));
    roots.push(cwd);
    const r = cp.spawnSync(process.execPath, [CHILD, mode, inject ? 'inject' : 'clean'], {
        cwd,
        encoding: 'utf8',
        timeout: CHILD_TIMEOUT_MS,
        env: Object.assign({}, process.env, { VANT_BRAIN: 'faultbrain' })
    });
    const line = String(r.stdout || '').split('\n').filter((l) => l.startsWith('##')).pop();
    let json = null;
    try { json = JSON.parse(line.slice(2)); } catch (e) { json = null; }
    return {
        mode,
        inject,
        status: r.status,
        timedOut: !!(r.error && r.error.code === 'ETIMEDOUT'),
        json,
        stderr: String(r.stderr || '').trim().split('\n').pop() || ''
    };
}

const detail = (r) => JSON.stringify({ status: r.status, timedOut: r.timedOut, json: r.json, stderr: r.stderr });

try {
    // ---------------------------------------------------------------- F0 ---
    // The harness's own control: the stub is NARROW. A path it matches throws,
    // and an unrelated write in the same child still lands. Without this, a
    // stub that broke every write would read as a wonderful fault result.
    {
        const r = run('stubScope', true);
        const j = r.json || {};
        report('F0 the fs stub is narrow: the injected path throws, an unrelated write lands',
            r.status === 0 && j.hit && j.hit.code === 'ENOSPC' && j.miss === 'written',
            detail(r));
    }

    // ---------------------------------------------------------------- F1 ---
    // ENOSPC on a state write: a named refusal AND the previous good file.
    {
        const fault = run('stateWrite', true);
        const j = fault.json || {};
        report('F1 ENOSPC on a state write refuses by name and leaves the previous state byte-identical',
            fault.status === 0 && j.plain === false && j.merged && j.merged.ok === false
                && j.merged.reason === 'write-failed' && /ENOSPC/.test(j.merged.detail || '')
                && Array.isArray(j.afterRows) && j.afterRows.length === 1 && j.afterRows[0] === 'good'
                && j.sameBytes === true,
            detail(fault));
    }

    // ---------------------------------------------------------------- F1b ---
    // The control: no injection, the same write lands and is readable.
    {
        const clean = run('stateWrite', false);
        const j = clean.json || {};
        report('F1b CONTROL: without the injection the same state write lands (new rows on disk)',
            clean.status === 0 && j.plain === true && j.merged && j.merged.ok === true
                && Array.isArray(j.afterRows) && j.afterRows[0] === 'new',
            detail(clean));
    }

    // ---------------------------------------------------------------- F2 ---
    // EIO on a state read: refuse. Never "loaded: false, fresh install".
    {
        const fault = run('hydrateRead', true);
        const j = fault.json || {};
        report('F2 an EIO on a state read refuses: the state is never answered as a fresh install',
            fault.status === 0 && j.threw && j.result === null && j.applied === null && j.fileExists === true,
            detail(fault));
        // FINDING F2c, current behaviour: the refusal is the raw disk error.
        report('F2c FINDING: an EIO on a state read escapes as a raw EIO Error, not the typed E_STATE_READ',
            fault.status === 0 && j.threw && j.threw.code === 'EIO' && j.threw.isVant === false,
            detail(fault));
    }

    // ---------------------------------------------------------------- F2b ---
    {
        const clean = run('hydrateRead', false);
        const j = clean.json || {};
        report('F2b CONTROL: without the fault the same read applies the stored rows',
            clean.status === 0 && !j.threw && j.result && j.result.applied === true
                && Array.isArray(j.applied) && j.applied[0] === 'good',
            detail(clean));
    }

    // ---------------------------------------------------------------- F3 ---
    // EIO on the rename: the final file must keep its old bytes.
    {
        const fault = run('partialWrite', true);
        const j = fault.json || {};
        report('F3 a failed rename leaves the final file at its OLD bytes and no readable-name partial',
            fault.status === 0 && j.threw && j.threw.code === 'EIO' && j.finalBytes === 'OLD'
                && Array.isArray(j.partials) && j.partials.length === 0
                && Array.isArray(j.otherFiles) && j.otherFiles.length === 0,
            detail(fault));
    }

    // ---------------------------------------------------------------- F3b ---
    {
        const clean = run('partialWrite', false);
        const j = clean.json || {};
        report('F3b CONTROL: without the fault the same atomic write lands and leaves no temp',
            clean.status === 0 && !j.threw && j.finalBytes === 'NEW' && j.tempFiles === 0
                && Array.isArray(j.otherFiles) && j.otherFiles.length === 0,
            detail(clean));
    }

    // ---------------------------------------------------------------- F3c ---
    // The storage chain: refuses, cleans the stranded temp, and the WAL does not
    // replay the failed payload over the good file.
    {
        const fault = run('storageWrite', true);
        const j = fault.json || {};
        report('F3c a failed storage write cleans its temp and the WAL does not replay it (old bytes read back)',
            fault.status === 0 && j.threw && j.threw.code === 'EIO' && j.finalBytes === 'OLD'
                && Array.isArray(j.leftovers) && j.leftovers.length === 0 && j.wrote === 'OLD',
            detail(fault));
    }

    // ---------------------------------------------------------------- F3d ---
    {
        const clean = run('storageWrite', false);
        const j = clean.json || {};
        report('F3d CONTROL: without the fault the same storage write lands and reads back',
            clean.status === 0 && !j.threw && j.wrote === 'NEW' && j.leftovers.length === 0,
            detail(clean));
    }

    // ---------------------------------------------------------------- F4 ---
    // ENOSPC on the audit ledger: no row lost, no silent success, chain valid.
    {
        const fault = run('auditLedger', true);
        const j = fault.json || {};
        report('F4 ENOSPC on the audit ledger refuses and keeps every retained row (no false success)',
            fault.status === 0 && j.threw && j.afterRows === j.beforeRows && j.hasSecond === false
                && j.chainValid === true,
            detail(fault));
        // FINDING F4c, current behaviour: the ledger rethrows the raw disk error.
        report('F4c FINDING: the ledger refuses with a raw ENOSPC Error, not a typed VantError code',
            fault.status === 0 && j.threw && j.threw.code === 'ENOSPC' && j.threw.isVant === false,
            detail(fault));
    }

    // ---------------------------------------------------------------- F4b ---
    {
        const clean = run('auditLedger', false);
        const j = clean.json || {};
        report('F4b CONTROL: without the fault the same append lands as a second row and the chain verifies',
            clean.status === 0 && j.hasSecond === true && j.afterRows === j.beforeRows + 1
                && j.chainValid === true,
            detail(clean));
    }

    // ---------------------------------------------------------------- F5 ---
    // A 10s forward wall step: both freshness verbs refuse with the typed code.
    {
        const fault = run('clockJump', true);
        const j = fault.json || {};
        const refused = (j.seen || []).every((s) => s.answered === null && s.refused
            && s.refused.code === 'E_CLOCK_UNTRUSTED' && s.refused.isVant === true);
        report('F5 a 10s wall step makes withinWindow AND isBefore refuse E_CLOCK_UNTRUSTED',
            fault.status === 0 && j.jumps === 1 && j.trusted === false && j.direction === 'forward'
                && refused && (j.seen || []).length === 2,
            detail(fault));
    }

    // ---------------------------------------------------------------- F5b ---
    {
        const clean = run('clockJump', false);
        const j = clean.json || {};
        const answered = (j.seen || []).every((s) => s.refused === null && s.answered !== null);
        report('F5b CONTROL: with no step both verbs answer, and the guard reports zero jumps',
            clean.status === 0 && j.jumps === 0 && j.trusted === true && answered,
            detail(clean));
    }

    // ---------------------------------------------------------------- F6 ---
    // DNS NXDOMAIN mid-fetch on an allowlisted host: a hard failure, never a
    // cached or empty body.
    {
        const fault = run('dnsFetch', true);
        const j = fault.json || {};
        report('F6 a DNS failure mid-fetch never returns a body or a silent success',
            fault.status === 0 && j.answered === null && j.refused && j.refused.code === 'ENOTFOUND',
            detail(fault));
        // FINDING F6c, current behaviour: the transport error is not wrapped.
        report('F6c FINDING: a DNS failure mid-fetch escapes as a raw ENOTFOUND Error, not NETWORK_BLOCKED',
            fault.status === 0 && j.refused && j.refused.isVant === false,
            detail(fault));
    }

    // ---------------------------------------------------------------- F6b ---
    {
        const clean = run('dnsFetch', false);
        const j = clean.json || {};
        report('F6b CONTROL: with DNS answering, the same allowlisted fetch returns the body',
            clean.status === 0 && j.answered === 'ok' && j.refused === null,
            detail(clean));
    }

    // ---------------------------------------------------------------- F6d ---
    // A DNS-SERVER failure must not open the SSRF wall: the dial's own lookup
    // still sees the internal address and refuses it.
    {
        const wall = run('dnsWall', true);
        const j = wall.json || {};
        report('F6d a DNS-server failure is not an opening: the dial lookup still refuses an internal address',
            wall.status === 0 && j.answered === null && j.refused
                && j.refused.code === 'NETWORK_BLOCKED' && j.refused.reason === 'dns-rebinding',
            detail(wall));
    }

    // ---------------------------------------------------------------- F7 ---
    // Harness hygiene: every child finished on its own and none timed out.
    {
        const last = run('stubScope', false);
        report('F7 every scenario child exits on its own (a hung child is a harness fault)',
            last.status === 0 && last.timedOut === false && last.json && last.json.miss === 'written',
            detail(last));
    }
} finally {
    for (const root of roots) {
        try { fs.rmSync(root, { recursive: true, force: true }); } catch (e) { /* temp cleanup is best effort */ }
    }
}

console.log('\n=== fault injection: ' + results.passed + ' passed, ' + results.failed + ' failed ===');
process.exit(results.failed > 0 ? 1 : 0);
