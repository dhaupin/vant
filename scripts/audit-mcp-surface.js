#!/usr/bin/env node
'use strict';

/**
 * MCP surface sweep (#458) - the behavioural census over the tool registry.
 *
 * Pass 80 shipped this script as a one-off: 280 tools called with `{}` and a
 * skip list that never said why. That proved a command's schema existed; it
 * never proved a tool could ANSWER. #458's gap: 356 registered tools whose
 * tests assert only that the name is present, so a handler with a typo, a
 * missing await, or a `params.x.y` on an undefined `x` is only found when an
 * agent happens to call it.
 *
 * This is the census, not a rewrite. For every registered tool it:
 *   1. builds a MINIMAL VALID payload from the tool's own `inputSchema`
 *      (required fields only, typed placeholders, `enum` -> a read-flavored
 *      value when one exists, `default` honoured),
 *   2. calls it through the REAL door (`mcp.execute`, the same dispatch
 *      `/mcp/exec` uses - never the handler directly),
 *   3. classifies the answer:
 *        ok        - a value came back
 *        refused   - coded fail-closed refusal (a VantError, or an
 *                    `{ error }` / `{ code }` result) - acceptable
 *        invalid   - the door rejected the payload against the tool's own
 *                    declared schema (a schema/handler disagreement: the
 *                    sweep's payload is derived FROM that schema)
 *        raw-throw - a TypeError/ReferenceError/Error escaping the handler -
 *                    a defect
 *        hang      - no answer inside the per-tool bound - a defect
 *   4. fails (exit 1) on a raw-throw or hang that is not on the documented
 *      allowlist below,
 *   5. proves it did not touch the operator's state: the real brain
 *      (`models/private/vant`, `models/public/vant`), the real config
 *      (`models/state.json`, `vant.config.js`) and every tracked file are
 *      fingerprinted before the run and compared after. Any drift is
 *      reported as `escapes` and fails the run.
 *
 * SAFETY: mutating authority verbs are never auto-invoked (the guest door
 * already classifies them admin), and the destructive / process / network /
 * git / config-writing families are skipped by name - each with its reason in
 * SKIP below.
 *
 * Run it from a throwaway models ROOT, never the operator's checkout: five
 * tools (brain_geo_store, vant_memory_address, brain_link, brain_share,
 * vant_resolution_track) write to the models tree by cwd rather than to the
 * `VANT_BRAIN` scratch brain, and the template copy they touch must be one
 * that is disposable. The canary below is what proved that: run from a real
 * checkout, those five each left a file under models/private/vant or
 * models/public. tests/mcp-behavior-sweep.test.js builds the throwaway tree:
 *
 *   cd <scratch-tree>            # contains models/ (copy) and lib -> <repo>/lib
 *   VANT_BRAIN=sweep-probe node <repo>/scripts/audit-mcp-surface.js [--json=<path>]
 *
 * Exit: 0 clean, 1 defect, 2 the environment refused the run.
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const TIMEOUT_MS = Math.max(250, Number(process.env.VANT_SWEEP_TIMEOUT_MS) || 5000);
// `--json` prints the report on stdout (libs log there too, so machine
// consumers use `--json=<path>`: the report is written to that file and the
// noisy stdout stays human-only).
const JSON_ARG = process.argv.find(a => a === '--json' || a.startsWith('--json='));
const JSON_PATH = JSON_ARG && JSON_ARG.startsWith('--json=') ? path.resolve(ROOT, JSON_ARG.slice('--json='.length)) : '';
const AS_JSON = Boolean(JSON_ARG) && !JSON_PATH;
// Test seam for the suite's discrimination pin: register one handler that
// throws, sweep it like any other tool, and watch the census classify it.
const INJECT_NAME = process.env.VANT_SWEEP_INJECT_THROW || '';

// ---------- the documented skip list ----------
// Every entry says WHY. A silent skip is how a census lies.

const R = {
    AUTHORITY: 'privilege-authority verb (guest-door admin class) - never auto-invoked',
    DESTRUCTIVE: 'destructive on the brain or the working tree - a census must not delete',
    GIT_WRITE: 'writes the checkout through git (branch/commit/auto)',
    CONFIG_WRITE: 'persists into the operator config, outside the scratch brain',
    STATE_WRITE: 'rewrites models/state.json (the operator brain stack)',
    PROCESS: 'spawns a process, runs code, or blocks on a live peer',
    NETWORK: 'outbound network / remote provider / sync with a peer',
    PROVIDER: 'may call a configured embedding/LLM provider (network)',
    WATCH: 'blocks on a live stream or watcher with no peer to answer'
};

const SKIP = new Map([
    // Destructive: deletes, clears, resets, backups and bulk overwrites.
    ['agent_kill', R.DESTRUCTIVE],
    ['vant_brain_clear', R.DESTRUCTIVE],
    ['vant_brain_clear_dropbox', R.DESTRUCTIVE],
    ['vant_brain_clear_handlers', R.DESTRUCTIVE],
    ['vant_brain_delete_file', R.DESTRUCTIVE],
    ['vant_brain_drop_file', R.DESTRUCTIVE],
    ['vant_brain_restore', R.DESTRUCTIVE],
    ['vant_brain_backup', R.DESTRUCTIVE],
    ['vant_brain_stash', R.DESTRUCTIVE],
    ['vant_memory_clear', R.DESTRUCTIVE],
    ['vant_storage_rm', R.DESTRUCTIVE],
    ['vant_delete_island', R.DESTRUCTIVE],
    ['vant_tmp_cacheClear', R.DESTRUCTIVE],
    ['vant_tmp_dropboxClear', R.DESTRUCTIVE],
    ['vant_tmp_dropboxDelete', R.DESTRUCTIVE],
    ['vant_tmp_myStuffDelete', R.DESTRUCTIVE],
    ['vant_tmp_yourStuffDelete', R.DESTRUCTIVE],
    ['vant_boot_reset', R.DESTRUCTIVE],
    ['cron_cancel', R.DESTRUCTIVE],
    ['market_cancelTrade', R.DESTRUCTIVE],
    ['stream_delete', R.DESTRUCTIVE],
    ['vant_universe_fork', R.DESTRUCTIVE],
    ['vant_universe_snapshot', R.DESTRUCTIVE],
    ['vant_universe_resume', R.DESTRUCTIVE],
    ['vant_bulk_create_islands', R.DESTRUCTIVE],
    ['vant_update_island_triggers', R.DESTRUCTIVE],
    ['vant_export_islands', R.DESTRUCTIVE],
    ['vant_scenario_task', R.DESTRUCTIVE],
    // Git writes: these mutate the checkout the sweep runs in.
    ['vant_commit', R.GIT_WRITE],
    ['vant_create_branch', R.GIT_WRITE],
    ['vant_switch_branch', R.GIT_WRITE],
    ['vant_branch_auto', R.GIT_WRITE],
    // Operator config / brain stack.
    ['vant_config_set', R.CONFIG_WRITE],
    ['brain_switch', R.STATE_WRITE],
    ['vant_boot_init', R.STATE_WRITE],
    // Processes, code execution, spawns.
    ['compute_eval', R.PROCESS],
    ['compute_invoke', R.PROCESS],
    ['vant_compute_eval', R.PROCESS],
    ['vant_compute_invoke', R.PROCESS],
    ['vant_shell_exec', R.PROCESS],
    ['vant_shell_spawn', R.PROCESS],
    ['vant_shell_capture', R.PROCESS],
    ['agent_spawn', R.PROCESS],
    ['vant_agents_delegate_mcp', R.PROCESS],
    ['vant_load_island', R.PROCESS],
    ['cron_run', R.PROCESS],
    // Network, remote peers, sync, providers.
    ['vant_network_fetch', R.NETWORK],
    ['vant_network_fetchJson', R.NETWORK],
    ['vant_remote_call', R.NETWORK],
    ['vant_remote_addProvider', R.NETWORK],
    ['vant_remote_removeProvider', R.NETWORK],
    ['vant_sync', R.NETWORK],
    ['vant_sync_pullAny', R.NETWORK],
    ['vant_sync_pushAll', R.NETWORK],
    ['vant_sync_rebase', R.NETWORK],
    ['agora_pull', R.NETWORK],
    ['agora_push', R.NETWORK],
    ['brain_push', R.NETWORK],
    ['vant_connector_connect', R.NETWORK],
    ['vant_embed', R.PROVIDER],
    ['vant_embed_similarity', R.PROVIDER],
    ['vant_rerank', R.PROVIDER],
    ['vant_search', R.PROVIDER],
    ['vant_search_hybrid', R.PROVIDER],
    ['vant_search_hyde', R.PROVIDER],
    ['vant_search_multiquery', R.PROVIDER],
    ['vant_search_semantic', R.PROVIDER],
    ['vant_memory_query', R.PROVIDER],
    // Watchers with no peer to answer.
    ['stream_watch', R.WATCH]
]);

// Known, documented defects the census may report without failing the run.
// Empty by design: a coded refusal is the accepted answer for a tool that
// needs a live peer, a grant or a configured provider, so a raw throw or a
// hang is always a defect. A row is added only with a reason and the issue
// that owns the fix - never to make a red sweep green.
const ALLOWLIST = {};

// ---------- payload synthesis (from the tool's own schema) ----------

const READ_PREF = /^(read|list|get|status|stats|state|peek|info|inspect|describe|verify|check|health|whoami|show|current|ls|query|corpus|trace|open|history)$/i;
const SAFE_ID = 'sweep-probe';
const SAFE_TEXT = 'sweep probe';
const SAFE_PATH = 'sweep-probe';

function _stringFor(key, def) {
    if (Array.isArray(def.enum) && def.enum.length) {
        const read = def.enum.find(v => typeof v === 'string' && READ_PREF.test(v));
        return read !== undefined ? read : def.enum.find(v => typeof v === 'string') || String(def.enum[0]);
    }
    if (def.format === 'uuid') return '00000000-0000-4000-8000-000000000000';
    if (def.format === 'date-time') return new Date(0).toISOString();
    if (/(url|uri|href|endpoint)/i.test(key)) return 'http://127.0.0.1:1/sweep-probe';
    if (/e-?mail/i.test(key)) return 'sweep@example.invalid';
    if (/(path|file|dir|root|destination)/i.test(key)) return SAFE_PATH;
    if (/(content|body|text|message|msg|query|q|prompt|code|title|insight|note|data|payload|value|reason|description|task|topic|thread|statement|answer)/i.test(key)) return SAFE_TEXT;
    let s = SAFE_ID;
    const min = Number(def.minLength) || 0;
    if (min > s.length) s = (s + '-' + 'x'.repeat(min)).slice(0, min);
    const max = Number(def.maxLength) || 0;
    if (max && s.length > max) s = s.slice(0, max);
    return s;
}

function _numberFor(def) {
    if (typeof def.minimum === 'number' && Number.isFinite(def.minimum)) return def.minimum;
    if (typeof def.exclusiveMinimum === 'number' && Number.isFinite(def.exclusiveMinimum)) return def.exclusiveMinimum + 1;
    const max = typeof def.maximum === 'number' ? def.maximum : null;
    if (max !== null && max < 1 && max >= 0) return max;
    return 1;
}

/** Minimal payload for `schema`: required keys only, typed, recursive. */
function minimalPayload(schema) {
    if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return {};
    const props = (schema.properties && typeof schema.properties === 'object') ? schema.properties : {};
    const required = Array.isArray(schema.required) ? schema.required : [];
    const out = {};
    for (const key of required) {
        out[key] = _valueFor(key, props[key] || {});
    }
    return out;
}

function _valueFor(key, def) {
    if (def && def.default !== undefined) return def.default;
    let type = def && def.type;
    if (Array.isArray(type)) type = type.find(t => t !== 'null') || 'string';
    switch (type) {
        case 'string': return _stringFor(key, def);
        case 'number':
        case 'integer': return _numberFor(def);
        case 'boolean': return false;
        case 'null': return null;
        case 'array': {
            const n = Math.min(Math.max(Number(def.minItems) || 1, 1), 2);
            return Array.from({ length: n }, () => _valueFor(key, def.items || {}));
        }
        case 'object': {
            if (def.properties) return minimalPayload(def);
            return {};
        }
        default:
            // No declared type: a string is the least destructive guess.
            return SAFE_ID;
    }
}

// ---------- the canary: did the sweep touch the operator's state? ----------

function trackedChanges() {
    try {
        const out = execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], {
            cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']
        });
        return out.split('\n').map(l => l.trim()).filter(Boolean).sort();
    } catch (_e) {
        return [];
    }
}

function treeDigest(rel) {
    const root = path.join(ROOT, rel);
    const out = [];
    if (!fs.existsSync(root)) return out;
    const walk = (dir) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const abs = path.join(dir, entry.name);
            const r = path.relative(root, abs);
            if (entry.isDirectory()) { walk(abs); continue; }
            try {
                const st = fs.statSync(abs);
                out.push(`${r}:${st.size}:${Math.round(st.mtimeMs)}`);
            } catch (_e) {
                out.push(`${r}:unreadable`);
            }
        }
    };
    walk(root);
    return out.sort();
}

function snapshot() {
    const state = stateSnapshot();
    return { tracked: trackedChanges(), ...state };
}

/** Brain + config only (no git): cheap enough to run after EVERY tool, so an
 * escape is attributed to the tool that caused it instead of the whole run.
 *
 * The config fingerprint is SEMANTIC, not an mtime: `models/state.json`
 * carries runtime telemetry (`lastSession`, `neurons`, `updated`) that any
 * session-touching call rewrites legitimately; what must never change under a
 * scratch brain is the CONFIG - the stack, the current brain, the mode - and
 * `vant.config.js`'s bytes. */
function configFingerprint() {
    const out = [];
    const stateFile = path.join(ROOT, 'models', 'state.json');
    if (fs.existsSync(stateFile)) {
        try {
            const st = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
            out.push('state.json:stack=' + JSON.stringify(st.stack) +
                ';currentBrain=' + JSON.stringify(st.currentBrain) +
                ';mode=' + JSON.stringify(st.mode));
        } catch (_e) {
            out.push('state.json:unparseable');
        }
    }
    const cfg = path.join(ROOT, 'vant.config.js');
    if (fs.existsSync(cfg)) {
        out.push('vant.config.js:' + require('crypto').createHash('sha1').update(fs.readFileSync(cfg)).digest('hex'));
    }
    return out;
}

function stateSnapshot() {
    return {
        brain: {
            private: treeDigest('models/private/vant'),
            public: treeDigest('models/public')
        },
        config: configFingerprint()
    };
}

function escapesBetween(before, after) {
    const out = {};
    const diff = (a, b) => {
        const set = new Set(a || []);
        return (b || []).filter(x => !set.has(x));
    };
    if (Array.isArray(before.tracked) && Array.isArray(after.tracked)) {
        const tracked = diff(before.tracked, after.tracked);
        if (tracked.length) out.tracked = tracked;
    }
    for (const side of ['private', 'public']) {
        const d = diff(before.brain[side], after.brain[side]);
        if (d.length) out['brain_' + side] = d;
    }
    const cfg = diff(before.config, after.config);
    if (cfg.length) out.config = cfg;
    return out;
}

// ---------- dispatch + classification ----------

function _sleep(ms) {
    return new Promise(resolve => {
        const t = setTimeout(resolve, ms);
        if (t.unref) t.unref();
    });
}

function _classifyResult(r) {
    if (r && typeof r === 'object') {
        if (r.error === 'MCP_INPUT_INVALID') {
            return { cls: 'invalid', msg: 'declared schema rejected the derived payload: ' + JSON.stringify(r.problems || r.error).slice(0, 140) };
        }
        if (r.error || r.code) {
            return { cls: 'refused', msg: String(r.error || r.code).slice(0, 100) };
        }
    }
    return { cls: 'ok', msg: '' };
}

async function sweepOne(mcp, tool) {
    const payload = minimalPayload(tool.inputSchema);
    let raced;
    try {
        raced = await Promise.race([
            (async () => {
                try {
                    return { value: await mcp.execute(tool.name, payload) };
                } catch (e) {
                    return { threw: e };
                }
            })(),
            _sleep(TIMEOUT_MS).then(() => ({ hang: true }))
        ]);
    } catch (e) {
        // mcp.execute itself should never reject synchronously past the race.
        raced = { threw: e };
    }

    if (raced.hang) return { cls: 'hang', msg: `no answer in ${TIMEOUT_MS}ms`, payload };
    if (raced.threw) {
        const e = raced.threw;
        const cname = (e && e.constructor && e.constructor.name) || 'Unknown';
        const detail = `${cname}: ${String((e && e.message) || e).slice(0, 160)}`;
        if (cname === 'VantError' || (e && typeof e.code === 'string' && /^[A-Z][A-Z0-9_]+$/.test(e.code))) {
            return { cls: 'refused', msg: '[thrown] ' + detail, payload };
        }
        return { cls: 'raw-throw', msg: detail, payload, stack: (e && e.stack) ? String(e.stack).split('\n').slice(0, 4).join(' | ') : '' };
    }
    return { ..._classifyResult(raced.value), payload };
}

// ---------- main ----------

async function main() {
    const brain = String(process.env.VANT_BRAIN || '').trim();
    if (!brain) {
        console.error('REFUSED: set VANT_BRAIN to a scratch brain (never sweep the real one)');
        process.exit(2);
    }
    if (brain === 'vant' || brain === 'axolotl') {
        console.error(`REFUSED: VANT_BRAIN='${brain}' names a real brain`);
        process.exit(2);
    }

    const mcp = require(path.join(ROOT, 'lib', 'mcp'));
    const guests = require(path.join(ROOT, 'lib', 'guests'));

    if (INJECT_NAME) {
        mcp.addMethod(INJECT_NAME, {
            description: 'injected sweep probe (never a real tool)',
            inputSchema: { type: 'object', properties: {} },
            handler: async () => { throw new TypeError('injected sweep probe'); }
        });
    }

    const tools = mcp.listTools().slice().sort((a, b) => a.name.localeCompare(b.name));
    const started = Date.now();
    const before = snapshot();
    let prevState = { brain: before.brain, config: before.config };
    const buckets = { ok: [], refused: [], invalid: [], 'raw-throw': [], hang: [] };
    const skipped = [];
    const touched = [];   // tools whose run changed the operator's brain/config

    for (const tool of tools) {
        const authority = guests.classifyTool(tool.name) === 'admin';
        const reason = authority ? R.AUTHORITY : SKIP.get(tool.name);
        if (reason) {
            skipped.push({ name: tool.name, reason });
            continue;
        }
        const row = await sweepOne(mcp, tool);
        buckets[row.cls].push({
            name: tool.name,
            msg: row.msg,
            payload: row.payload,
            ...(row.stack ? { stack: row.stack } : {})
        });
        const state = stateSnapshot();
        const drift = escapesBetween(prevState, state);
        if (Object.keys(drift).length) touched.push({ name: tool.name, drift });
        prevState = state;
    }

    const after = snapshot();
    const escapes = escapesBetween(before, after);
    const report = {
        brain,
        total: tools.length,
        swept: buckets.ok.length + buckets.refused.length + buckets.invalid.length + buckets['raw-throw'].length + buckets.hang.length,
        counts: {
            ok: buckets.ok.length,
            refused: buckets.refused.length,
            invalid: buckets.invalid.length,
            raw: buckets['raw-throw'].length,
            hang: buckets.hang.length,
            skipped: skipped.length
        },
        buckets,
        skipped,
        touched,
        escapes,
        allowlist: ALLOWLIST,
        durationMs: Date.now() - started
    };

    if (JSON_PATH) {
        fs.writeFileSync(JSON_PATH, JSON.stringify(report, null, 2) + '\n');
    }
    if (AS_JSON) {
        process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    } else {
        console.log('=== MCP SURFACE SWEEP (#458) ===');
        console.log(`brain: ${brain} | tools: ${report.total} | swept: ${report.swept} (${report.durationMs}ms)`);
        console.log(`ok ${report.counts.ok} | refused ${report.counts.refused} | invalid ${report.counts.invalid} | raw ${report.counts.raw} | hang ${report.counts.hang} | skipped ${report.counts.skipped}`);
        for (const cls of ['raw-throw', 'hang', 'invalid', 'refused']) {
            if (!buckets[cls].length) continue;
            console.log(`\n${cls} (${buckets[cls].length}):`);
            for (const row of buckets[cls]) console.log('  ' + row.name + '  [' + row.msg + ']');
        }
        console.log(`\nskipped (${skipped.length}), each with its reason:`);
        for (const row of skipped) console.log('  ' + row.name + '  [' + row.reason + ']');
        if (Object.keys(escapes).length) {
            console.log('\nESCAPES (the sweep touched the operator state):');
            for (const [k, v] of Object.entries(escapes)) console.log('  ' + k + ': ' + v.join(', '));
            for (const row of touched) console.log('    by ' + row.name + ': ' + JSON.stringify(row.drift));
        }
    }

    const unallowlisted = [
        ...buckets['raw-throw'].filter(r => !ALLOWLIST[r.name]).map(r => 'raw:' + r.name),
        ...buckets.hang.filter(r => !ALLOWLIST[r.name]).map(r => 'hang:' + r.name)
    ];
    if (unallowlisted.length || Object.keys(escapes).length) process.exit(1);
    process.exit(0);
}

module.exports = {
    minimalPayload,
    sweepOne,
    _stringFor,
    _numberFor,
    // The suite pins the shape: every skip must name one of these reasons.
    SKIP,
    REASONS: R
};

// Test seam only: the suite requires this module for minimalPayload(); the CLI
// runs when executed directly.
if (require.main === module) {
    main().catch(e => { console.error('sweep crashed:', e); process.exit(2); });
}
