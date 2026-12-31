/**
 * The human surface of `vant health` - a RENDERER, not a judge
 * (issues #450, #452, #510 sweep).
 *
 * Every line below is drawn from a row produced by
 * `lib/health-report.collect()`. Nothing here probes the filesystem, the
 * sandbox or the lock layer, and nothing here decides whether a check passed:
 * the glyph is the row's own status and the exit code is
 * `lib/health-verdict.js`'s. That is the fix - the old `bin/health.js` ran a
 * second copy of every probe, chose its own glyphs (backup NEVER/STALE showed
 * a red `✗` where the machine report said `warn`) and had no exit path at all,
 * so a failing tree printed FAIL and exited 0.
 *
 * Wording is the operator-facing contract and is deliberately unchanged where
 * a suite or a doc pins it; the only intentional glyph change is the backup
 * finding, which now draws the same `⚠` the report classifies it as.
 */

'use strict';

const theme = require('./theme');

const SECTIONS = [
    ['brain', '📦 Model:'],
    // (vant#626) The growth policy gets its own line: the size and the
    // ceiling belong together, and a soft/hard crossing is the one fact an
    // operator needs before the next write refuses.
    ['brain-size', '📏 Brain size:'],
    ['config', '⚙️  Config:'],
    ['env', '🔐 Environment:'],
    ['dirs', '📁 Directories:'],
    ['sandbox', '🛡️  Capabilities:'],
    ['lock', '🔐 Lock:'],
    // (vant#659) The install-level lock is not the per-brain mutex or the lease:
    // it answers "is another process using this models directory?". It gets its
    // own section, so a refusal or a stale lock is drawn by name.
    ['install-lock', '🔒 Install lock:'],
    // (vant#597) The purpose-key audit is a configuration verdict: a shared
    // secret must be drawn beside the config, not under "Additional checks:".
    ['keys', '🔑 Key separation:'],
    ['brain-integrity', '🧬 Brain integrity:'],
    // (T1249-VANT-BY8Y4) corrupt/quarantined semantic memory is its own row.
    ['memory-integrity', '🧠 Memory integrity:'],
    ['backup', '💾 Backup staleness:'],
    ['migration', '🧠 Brain layout:'],
    ['debris', '🧹 Write debris:'],
    // (round-27) `state` was the last registered check with no label here, so
    // the one row about the store that holds the brain stack itself was drawn
    // under the anonymous "Additional checks:" heading. Every check id
    // lib/health-report.collect() registers now has a section.
    ['state', '🗄️  State:'],
    // (round-24) Both of these used to fall into the fallback "Additional
    // checks:" list, so the audit trail and the escrow ledger - two stores
    // whose corruption blocks every later write - were drawn as anonymous
    // one-liners under a heading that names nothing.
    ['audit-ledger', '📜 Audit trail:'],
    // (round 82) The archive family ceiling is part of the trail's story: a
    // bounded ledger whose archives are unbounded is the same gap one directory
    // over, so its numbers belong under the trail, not in the fallback list.
    ['audit-archives', '🗃️  Audit archives:'],
    ['escrow-budget', '💰 Escrow ledger:'],
    // (vant#547) The chain witness must be drawn, not just collected: the row
    // that catches a bypassed security chain belongs beside the stores it
    // protects, not under the anonymous "Additional checks:" heading.
    ['chain-witness', '🔗 Security chain:'],
    // (round 349, T1071) The lockout guard belongs beside the chain: a live
    // block is the operator's own door refusing a client, and the address it
    // names is the argument `vant vaf unblock` needs.
    ['vaf-blocks', '🚧 Lockout guard:'],
];

function glyph(status) {
    if (status === 'fail') return theme.status.fail;
    // (vant#609) `unknown` draws as a warning mark, never as a pass: the
    // operator must see that a probe did not answer.
    if (status === 'warn' || status === 'unknown') return theme.status.warn;
    return theme.status.ok;
}

function statusLine(status, text) {
    return '  ' + glyph(status)(text);
}

/** A plain continuation line (no glyph), as the old output had. */
function plain(text) {
    return '  ' + text;
}

const WANTED = 'identity.md, meta.json, lessons.md';

function brainLines(row, report) {
    const out = [];
    const data = row.data || {};
    if (row.status === 'ok') {
        // The brain the runtime POINTS at exists even when its content is the
        // public starter layer underneath it (#297) - say both, in that order.
        out.push(statusLine('ok', 'Brain exists at ' + (data.path || report.brainPath)));
        if (data.layered) out.push(statusLine('ok', row.detail));
    } else {
        out.push(statusLine(row.status, row.detail));
    }
    if (row.status !== 'fail') {
        const ambient = report.brainSource === 'VANT_BRAIN' || report.brainSource === '--brain';
        const detail = report.brainDetail ? ' (' + report.brainDetail + ')' : '';
        const line = 'Source: ' + report.brainSource + detail;
        out.push(statusLine(ambient || report.brainPinned ? 'warn' : 'ok', line));
        const envBrain = process.env.VANT_BRAIN;
        if (envBrain) {
            try {
                const b = require('./brain');
                if (typeof b.isScratchBrain === 'function' && b.isScratchBrain(envBrain)) {
                    out.push(statusLine('warn', envBrain + ' is a SCRATCH — throwaway brain'));
                }
            } catch (e) { /* provenance is a courtesy, never a failure */ }
        }
        for (const c of report.brainConflicts || []) {
            out.push(statusLine('warn', 'CONFLICT: ' + c.key + '=' + c.value
                + ' disagrees with the resolved brain ' + report.brainPath
                + ' — the libraries follow ' + report.brainSource + ', not ' + c.key));
        }
        // (health lane, 2026-12-04) The layered sentence used to be drawn TWICE:
        // once above from row.detail (the report's own line) and once here from
        // data.layered. One fact printed twice reads as two findings.
        if (!data.layered && !data.markers) {
            out.push(statusLine('warn', 'No template markers at root (wanted: ' + WANTED
                + ') — brain is in use, scaffold skipped'));
        }
        if (data.model) out.push(plain('→ ' + theme.value(data.model)));
    } else {
        out.push(plain('Wanted marker files: ' + WANTED));
        out.push(plain('Use models/public templates for fresh install'));
    }
    return out;
}

function dirsLines(row) {
    const data = row.data || {};
    const out = [];
    for (const item of data.items || []) {
        const label = item.label + '/';
        if (item.kind === 'install') {
            out.push(statusLine(item.status, item.present
                ? label + ' (install root)'
                : label + ' missing (install root: ' + data.installRoot + ')'));
        } else {
            out.push(statusLine(item.status, item.present ? label : label + ' missing'));
        }
    }
    if (data.state) out.push(statusLine('ok', (data.brainPath || '') + '/.state.json'));
    return out;
}

function sandboxLines(row) {
    const data = row.data || {};
    const posture = data.posture || {};
    const out = [];
    if (posture.source === 'unknown') {
        return [statusLine('warn', 'Sandbox posture unavailable: ' + (posture.error || 'unknown error'))];
    }
    const on = Object.entries(posture.capabilities || {}).filter(([, allowed]) => allowed).map(([name]) => name);
    if (posture.enforcing) {
        out.push(statusLine('ok', 'ENFORCING (configured) — allowed: ' + (on.length ? on.join(', ') : 'nothing')));
        out.push(plain(posture.source === 'operator-grant'
            ? 'Source: operator grant (orgchart.operatorCapabilities; boot applies it widen-only)'
            : 'Source: config (sandbox capabilities/scopes)'));
    } else if (posture.source === 'durable-grants') {
        out.push(statusLine('warn', 'ALLOW-BY-DEFAULT, widened by ' + posture.grants
            + ' durable grant(s) — allowed: ' + (on.length ? on.join(', ') : 'nothing')));
        out.push(plain('Configure sandbox capabilities to enforce.'));
    } else {
        out.push(statusLine('warn', 'ALLOW-BY-DEFAULT — capabilities are NOT enforcing (nothing configured, no durable grants)'));
        out.push(plain('Configure it: ' + theme.value('vant org grant --capabilities canWrite')
            + '   (durable: add --persist)'));
    }
    return out;
}

function lockLines(row) {
    if (row.status !== 'ok' || !row.data || !row.data.layer) {
        return [statusLine(row.status, row.detail)];
    }
    const d = row.data;
    const m = d.mutex || {};
    const l = d.leaseStats || {};
    const out = [
        statusLine('ok', d.layer.name + ' (' + d.layer.type + ') enabled=' + d.layer.enabled),
        statusLine('ok', d.lease
            ? 'Lease held by ' + d.lease.agentId + ' (' + d.lease.age + 'ms old)'
            : 'No active lease (brain is free to write)'),
        plain('Held across stack: ' + d.held),
        // STATUS-FIELD-OK: held is a REAL lock.stats() field (acquire refused
        // because a live peer owns the file) — a mutex counter, not ledger data.
        plain('Mutex (this process): acquires=' + m.acquires + ' held=' + m.held // STATUS-FIELD-OK
            + ' unavailable=' + m.unavailable + ' takeovers=' + m.takeovers
            + ' refusals=' + m.aborted + ' bodyErrors=' + m.bodyErrors
            + ' holdMaxMs=' + m.holdMsMax),
        plain('Lease (this process): granted=' + l.granted + ' refreshed=' + l.refreshed
            + ' denied=' + l.denied + ' released=' + l.released
            + ' releaseDenied=' + l.releaseDenied + ' forced=' + l.forced),
    ];
    return out;
}

function integrityLines(row, opts) {
    const d = row.data || {};
    const out = [];
    if (d.root) {
        out.push(statusLine('ok', 'root ' + String(d.root).slice(0, 12) + '… (' + d.files + ' content file(s))'));
    }
    for (const bad of d.bad || []) {
        out.push(statusLine('fail', 'UNREADABLE: ' + bad.path + ' — ' + bad.error));
    }
    if ((d.badCount || 0) > 3) out.push(plain('  … and ' + (d.badCount - 3) + ' more'));
    if ((d.badCount || 0) > 0) return out;
    if (row.status === 'ok') {
        out.push(statusLine('ok', 'verified against last anchor'));
    } else if (row.status === 'warn') {
        out.push(statusLine('warn', opts.anchorNote || 'no anchor recorded yet (nothing to verify against)'));
    } else {
        out.push(statusLine('fail', 'DIVERGED from last anchor'));
        if (d.divergence) out.push(plain('  ' + d.divergence));
        // (horcrux-resolver lane) The advice is a plain command now: the CLI
        // anchor resolves the SAME brain this report measured (both go through
        // lib/brain-path-cli), so the old node -e incantation is unnecessary.
        out.push(plain('  If this change was intentional, re-anchor: vant horcrux anchor'));
    }
    return out;
}

function backupLines(row) {
    const d = row.data || {};
    const out = [];
    if (d.ledgerError) {
        out.push(statusLine('warn', 'receipt ledger unreadable (' + d.ledgerError
            + ') — treat every brain as NEVER until `vant backup create` stamps it'));
    }
    for (const b of d.brains || []) {
        if (b.status === 'NEVER') {
            // (issue #252) an absence-of-data finding: never a silent green
            // light, and never a fatal either — a fresh install has never
            // backed up by definition.
            out.push(statusLine('warn', b.brain + ': NEVER backed up (FINDING) — one resync is a burial; run `vant backup create`'));
        } else if (b.status === 'STALE') {
            out.push(statusLine('warn', b.brain + ': last backup ' + b.ageHuman
                + ' (FINDING, window ' + Math.round((d.windowMs || 0) / 60000) + 'm)'));
        } else {
            out.push(statusLine('ok', b.brain + ': last backup ' + (b.ageHuman || 'recent')));
        }
    }
    const zone = d.zone || {};
    if (zone.insideRepo) {
        out.push(statusLine('warn', 'EPHEMERAL ZONE: models root inside git mount ' + zone.gitRoot
            + ' — untracked content dies on resync (issue #252 was that lesson)'));
    } else if (d.zone) {
        out.push(statusLine('ok', 'models root is outside any git mount (durable-zone posture)'));
    }
    return out;
}

function migrationLines(row) {
    // (vant#656, gap closed) TWO verdicts share this section. The legacy-import
    // notice below is a warning with a command that fixes it; a downgraded tree
    // is a FAIL with no in-binary fix at all - `vant migrate` refuses it too, so
    // printing "run vant migrate" over it was advice that could not work.
    const d = (row && row.data) || {};
    if (d.downgrade) {
        return [
            statusLine('fail', 'Brain layout is v' + d.onDisk + '; this binary supports up to v'
                + d.supported + ' - READ-ONLY'),
            plain('The tree was written by a newer vant. Reads work; every write refuses with '
                + theme.value('E_LAYOUT_DOWNGRADE') + '.'),
            plain('Remedy: ' + theme.value(d.remedy || 'upgrade the binary') + ' (marker '
                + (d.marker || 'models/private/.layout-version.json') + ')'),
        ];
    }
    return [
        statusLine('warn', 'OLD-STYLE BRAIN detected (pre-multi-brain layout)'),
        plain('Your brain is not visible to the current loader until migrated.'),
        plain('Run: ' + theme.value('vant migrate --apply') + '   (name it: vant migrate --apply --brain-name <name>)'),
    ];
}

function debrisLines(row) {
    const d = row.data || {};
    const found = d.found || [];
    const out = [];
    if (found.length === 0) {
        return [statusLine('ok', 'No stranded write temps (' + d.scanned + ' files scanned)')];
    }
    if (d.swept) {
        out.push(statusLine('ok', 'Swept ' + d.removed + ' debris file(s) of ' + found.length
            + ' found (' + d.scanned + ' scanned):'));
    } else {
        out.push(statusLine('warn', found.length + ' stranded temp file(s) (' + d.scanned
            + ' scanned) — run `vant health --sweep` to remove:'));
    }
    for (const f of found.slice(0, 5)) {
        out.push(plain('  - ' + f.file + ' (' + Math.round(f.ageMs / 1000) + 's old, ' + f.bytes + 'B)'));
    }
    if (found.length > 5) out.push(plain('  … and ' + (found.length - 5) + ' more'));
    if (d.errors > 0) out.push(statusLine('warn', d.errors + ' unreadable entries skipped'));
    return out;
}

/**
 * Compose the human surface.
 *
 * @param {object} report  from lib/health-report.collect()
 * @param {object} [opts]  { anchorNote, quiet } - anchorNote is what the caller's
 *                         first-run anchor attempt did (the side effect lives
 *                         in bin/health.js; it never changes a status). quiet
 *                         renders only the verdict line for `-q`/`--quiet`.
 * @returns {{text: string, verdict: object}}
 */
function render(report, opts = {}) {
    const v = require('./health-verdict').verdict(report);
    const namedFor = (status) => status === 'fail' ? v.fails
        : status === 'unknown' ? v.unknowns
            : status === 'warn' ? v.warns : [];
    if (opts.quiet) {
        const named = namedFor(v.status);
        const suffix = named.length ? ' — ' + named.join(', ') : '';
        const text = statusLine(v.status, 'Health: ' + v.status.toUpperCase() + suffix
            + ' (' + v.total + ' checks)') + '\n';
        return { text, verdict: v };
    }
    const by = {};
    for (const row of report.checks || []) by[row.id] = row;
    const out = [];
    out.push('\n' + theme.vantHeader + ' Health Check\n');

    for (const [id, label] of SECTIONS) {
        const row = by[id];
        if (!row) continue;
        // The legacy-layout notice only exists when it applies: a clean tree
        // must not grow an empty "Brain layout" section.
        if (id === 'migration' && row.status === 'ok') continue;
        out.push(theme.label(label));
        let lines;
        if (id === 'brain') lines = brainLines(row, report);
        else if (id === 'dirs') lines = dirsLines(row);
        else if (id === 'sandbox') lines = sandboxLines(row);
        else if (id === 'lock') lines = lockLines(row);
        else if (id === 'brain-integrity') lines = integrityLines(row, opts);
        else if (id === 'backup') lines = backupLines(row);
        else if (id === 'migration') lines = migrationLines(row);
        else if (id === 'debris') lines = debrisLines(row);
        else lines = [statusLine(row.status, row.detail)];
        out.push(...lines);
        out.push('');
    }

    // (health lane) COMPLETENESS: the verdict counts every row it is given, so a
    // row whose id SECTIONS does not name was counted in the total and named in
    // the summary while never being drawn - an operator saw a FAIL summary with
    // no line for one counted check. Anything left over is drawn here.
    const drawn = new Set(SECTIONS.map(([id]) => id));
    const extra = (report.checks || []).filter((row) => row && !drawn.has(row.id));
    if (extra.length) {
        out.push(theme.label('Additional checks:'));
        for (const row of extra) out.push(statusLine(row.status, row.id + ': ' + row.detail));
        out.push('');
    }

    const named = namedFor(v.status);
    const suffix = named.length ? ' — ' + named.join(', ') : '';
    out.push(statusLine(v.status, 'Health: ' + v.status.toUpperCase() + suffix
        + ' (' + v.total + ' checks)'));
    out.push('');
    return { text: out.join('\n'), verdict: v };
}

module.exports = { render, SECTIONS };
