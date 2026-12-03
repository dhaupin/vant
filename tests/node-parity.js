#!/usr/bin/env node
/**
 * Node parity preflight — say out loud when the local major differs from the
 * version CI runs.
 *
 * Why this exists: a `wal.enabled` constructor cycle aborted node 22 mid-unwind
 * (`FATAL ERROR: RegExpCompiler Allocation failed`) while node 24 tolerated the
 * same loop. CI was red for hours and the wall was green locally on every run,
 * because nothing compared the two. `.nvmrc` is the pin (CI's `ci` and `sweep`
 * jobs run it); this module reads it and reports the difference before a sweep
 * spends 400s proving the wrong thing.
 *
 * Modes (VANT_NODE_PARITY):
 *   warn   (default) print the mismatch, run anyway
 *   strict refuse to run (exit 2) — use when chasing a version-sensitive bug
 *   off    say nothing
 *
 * In CI the mode defaults to `off`: each job pins its own node on purpose
 * (20.19 floor / 22 ci+sweep / 24 ceiling), so a mismatch there is the design,
 * not a mistake. Locally the default is `warn`.
 */

'use strict';

const fs = require('fs');
const path = require('path');

/** The pinned major from an `.nvmrc` (`22`, `v22.20.0`, `22 # comment`). */
function readPin(nvmrcPath) {
    let raw;
    try { raw = fs.readFileSync(nvmrcPath, 'utf8'); } catch (e) { return null; }
    const first = String(raw).split('\n').map((l) => l.trim()).find((l) => l && !l.startsWith('#'));
    const m = first && first.match(/^v?(\d+)/);
    return m ? m[1] : null;
}

/**
 * Pure verdict: no I/O, so the pin can drive every branch.
 * `want`/`got` are major version strings ('22'), `mode` is warn|strict|off.
 */
function check({ want, got, mode = 'warn' }) {
    if (mode === 'off') return { ok: true, fatal: false, message: null };
    if (!want || !got) return { ok: true, fatal: false, message: null };
    if (String(want) === String(got)) return { ok: true, fatal: false, message: null };
    const head = `node ${got} but .nvmrc pins ${want} (the version CI's ci/sweep lanes run)`;
    const message = mode === 'strict'
        ? `\n✗ ${head}. VANT_NODE_PARITY=strict refuses this run: re-run on node ${want}.`
        : `\n⚠ ${head}.\n  A green wall here does not mean a green CI: the node-22 abort behind the 2026-12-03 red shards was invisible on node 24.\n  Set VANT_NODE_PARITY=strict to refuse, or =off to silence.`;
    return { ok: false, fatal: mode === 'strict', message };
}

/** Read `.nvmrc` under `root` and check against the running node. */
function preflight({ root = process.cwd(), mode = process.env.VANT_NODE_PARITY || (process.env.CI ? 'off' : 'warn') } = {}) {
    const want = readPin(path.join(root, '.nvmrc'));
    const got = String(process.versions.node).split('.')[0];
    const verdict = check({ want, got, mode });
    return { ...verdict, want, got, mode };
}

module.exports = { readPin, check, preflight };
