#!/usr/bin/env node
/**
 * Dashboard issue model (the new dashboard work, read as a backlog).
 *
 * THE GAP this closes: the dashboard is 47 module folders plus an edge layer,
 * and every claim about a module ("it guides these tools", "it is pinned", "a
 * pack attacks it", "the docs describe it") lived in a different file. Nothing
 * joined them, so a module could ship a control that calls a door verb which
 * does not exist, a coverage row claiming a guided tool the UI never calls, or
 * no pin at all, and the frame would still render it.
 *
 * THE RULE: one issue per (module, check). A check that passes is recorded, not
 * dropped, so the census is a map and not only a complaint list. An OPEN issue
 * must appear in labs/issues/dashboard-baseline.json; a new one fails the gate
 * (the crashtest known-findings shape), so the backlog can only shrink by
 * intent, never grow by accident.
 *
 * LANES AND TEAMS (lib/teams vocabulary): a lane is the module's registry
 * `section` (observe/work/ops) or its `navCategory` (missions/relay) when the
 * module has migrated onto the hierarchy. A lane is a DEPT; a module is a TEAM
 * inside it; an issue is a work item owned by that team. `--seat` materialises
 * that chart through lib/teams in a scratch brain, so the census can be read as
 * an org chart instead of a list.
 *
 * Checks, per module (severity in brackets):
 *   manifest        [blocker] a module folder and a registry row exist for each other
 *   route           [blocker] the route is absolute and unique
 *   door-verb       [blocker] every exec("<verb>") the module calls is a real door tool
 *   guided-honoured [major]   a coverage row claiming "guided" names a tool the module calls
 *   pin             [major]   a vitest pin imports the module
 *   crashtest       [major]   a vant-dashboard pack row names the module
 *   refusal         [minor]   the module renders a refusal instead of sample data
 *   docs            [minor]   a docs/dashboard page names the route
 *
 * Run:
 *   node scripts/dashboard-issues.js              # write labs/issues/dashboard.{json,md}
 *   node scripts/dashboard-issues.js --check      # gate: an open issue not in the baseline fails
 *   node scripts/dashboard-issues.js --check --baseline other.json
 *   node scripts/dashboard-issues.js --json       # the report on stdout
 *   node scripts/dashboard-issues.js --seat       # build the org chart in a scratch brain
 *   node scripts/dashboard-issues.js --pair teams,traveler   # the focused two-team read
 *
 * Exit: 0 clean, 1 a new open issue, 2 usage or IO.
 */

'use strict';

// Repository check CLI: requires lib/mcp, which reads standalone config/state.
// Explicit legacy posture keeps the checker runnable outside a configured sandbox.
if (process.env.VANT_GATE_STRICT === undefined) process.env.VANT_GATE_STRICT = '0';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const OUT_DIR = path.join(ROOT, 'labs', 'issues');
const BASELINE = path.join(OUT_DIR, 'dashboard-baseline.json');

/** onboarding and settings probe an origin before a session exists. */
const RAW_FETCH_PROBE = new Set(['onboarding', 'settings']);

let _writeVerb = null;
/** The door's own classifier, so a check cannot drift from what the door calls a write. */
function writeVerb(verb) {
    if (_writeVerb === null) {
        try {
            const mcp = require(path.join(ROOT, 'lib/mcp'));
            _writeVerb = typeof mcp._isMcpWriteMethod === 'function' ? mcp._isMcpWriteMethod : () => true;
        } catch { _writeVerb = () => true; }
    }
    return _writeVerb(verb);
}

const CHECKS = [
    { id: 'manifest', severity: 'blocker' },
    { id: 'route', severity: 'blocker' },
    { id: 'door-verb', severity: 'blocker' },
    { id: 'guided-honoured', severity: 'major' },
    { id: 'pin', severity: 'major' },
    { id: 'crashtest', severity: 'major' },
    { id: 'refusal', severity: 'minor' },
    { id: 'no-raw-fetch', severity: 'blocker' },
    { id: 'seat', severity: 'major' },
    { id: 'empty-state', severity: 'minor' },
    { id: 'docs', severity: 'minor' },
    // Red-team group (round 186f): the sinks and disciplines that matter when
    // the dashboard is the thing under attack rather than the thing rendering.
    { id: 'html-injection', severity: 'blocker' },
    { id: 'blank-rel', severity: 'minor' },
    { id: 'storage-namespace', severity: 'major' },
    { id: 'event-source-url', severity: 'major' },
    { id: 'fetch-signal', severity: 'major' },
    { id: 'query-param-trust', severity: 'major' },
    { id: 'secret-client', severity: 'blocker' },
    { id: 'token-log', severity: 'major' },
    { id: 'cookie-flags', severity: 'major' },
    { id: 'cors-star', severity: 'major' },
    { id: 'destructive-confirm', severity: 'major' },
    { id: 'error-leak', severity: 'minor' },
    { id: 'sanitizer-wired', severity: 'blocker' }
];

const REDTEAM = new Set([
    'html-injection', 'blank-rel', 'storage-namespace', 'event-source-url', 'fetch-signal',
    'query-param-trust', 'secret-client', 'token-log', 'cookie-flags', 'cors-star',
    'destructive-confirm', 'error-leak', 'sanitizer-wired'
]);

/** Client infrastructure is a team too: the frame, the shared libs and the edge
 *  are where a module's trust is actually decided, so a red-team census that
 *  stopped at modules/ would grade the drawing and not the wall. */
const EDGE_TEAMS = [
    { id: 'edge-auth', lane: 'edge', files: ['functions/api/auth/request-otp.ts', 'functions/api/auth/session.ts', 'functions/api/auth/verify-otp.ts', 'functions/api/session.ts', 'functions/lib/auth_guard.ts'] },
    { id: 'edge-mcp', lane: 'edge', files: ['functions/api/mcp/exec.ts', 'functions/api/mcp/events.ts', 'functions/api/mcp/tools.ts'] },
    { id: 'edge-bridge', lane: 'edge', files: ['functions/lib/bridge.ts', 'functions/lib/provider.ts', 'functions/lib/kv.ts'] },
    { id: 'edge-relay', lane: 'edge', files: ['functions/api/r/relay.ts', 'functions/api/r/capabilities.ts'] },
    { id: 'edge-properties', lane: 'edge', files: ['functions/api/properties.ts', 'functions/api/users/index.ts', 'functions/api/users/set-status.ts'] },
    { id: 'edge-lander', lane: 'edge', files: ['functions/api/lander.ts', 'functions/lib/lander.ts'] },
    { id: 'edge-misc', lane: 'edge', files: ['functions/api/audit.ts', 'functions/api/breakers.ts', 'functions/api/build.ts', 'functions/api/dashboard-settings.ts', 'functions/api/health.ts', 'functions/lib/accounts.ts', 'functions/lib/email.ts', 'functions/lib/ledger.ts', 'functions/lib/dashboard-settings.ts'] },
    { id: 'frame-auth', lane: 'frame', files: ['src/frame/AuthGate.tsx', 'src/frame/conn.tsx'] },
    { id: 'frame-events', lane: 'frame', files: ['src/frame/events.ts'] },
    { id: 'frame-lander', lane: 'frame', files: ['src/frame/Lander.tsx'] },
    { id: 'frame-shell', lane: 'frame', files: ['src/frame/Frame.tsx', 'src/frame/Footer.tsx', 'src/frame/Refusal.tsx', 'src/frame/ToolRead.tsx', 'src/frame/ErrorBoundary.tsx', 'src/frame/Modal.tsx', 'src/frame/Properties.tsx'] },
    { id: 'frame-ops', lane: 'frame', files: ['src/frame/CommandPalette.tsx', 'src/frame/CarrierShare.tsx', 'src/frame/StructAudit.tsx', 'src/frame/ToolCall.tsx', 'src/frame/ToolPage.tsx', 'src/frame/ui.tsx'] },
    { id: 'lib-api', lane: 'lib', files: ['src/api.ts'] },
    { id: 'lib-state', lane: 'lib', files: ['src/state.ts'] },
    { id: 'lib-read', lane: 'lib', files: ['src/lib/tool-read.ts', 'src/lib/action-result.ts', 'src/lib/action-trail.ts'] },
    { id: 'lib-display', lane: 'lib', files: ['src/lib/plain-display.ts', 'src/lib/lilmd.ts', 'src/lib/error-status.ts', 'src/lib/status-result.ts'] },
    { id: 'lib-travel', lane: 'lib', files: ['src/lib/travel.ts', 'src/lib/seal.ts'] },
    { id: 'lib-profile', lane: 'lib', files: ['src/lib/profile.ts', 'src/lib/profile-store.ts', 'src/lib/dashboard-settings.ts', 'src/lib/build.ts'] },
    { id: 'app-entry', lane: 'app', files: ['src/main.tsx', 'src/frame/registry.ts', 'src/frame/nav.ts', 'src/frame/uistate.ts', 'src/frame/public-pages.ts'] }
];

function parseArgs(argv) {
    const opts = { check: false, json: false, seat: false, pair: null, help: false, baseline: null };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--check') opts.check = true;
        else if (a === '--json') opts.json = true;
        else if (a === '--seat') opts.seat = true;
        else if (a === '--help' || a === '-h') opts.help = true;
        else if (a === '--pair') opts.pair = (argv[++i] || '').split(',').filter(Boolean);
        else if (a === '--baseline') opts.baseline = argv[++i] || null;
        else return { error: 'unknown argument: ' + a };
    }
    return opts;
}

function read(p) {
    try { return fs.readFileSync(p, 'utf8'); } catch { return null; }
}

/** The MODULES array, parsed entry by entry. A regex over a TS literal is
 *  enough here because every entry is one flat object: the fields read below
 *  are the ones the frame itself reads, and a missing one is an issue, not a
 *  parse failure. */
function readRegistry(root) {
    const src = read(path.join(root, 'web/dashboard/src/frame/registry.ts'));
    if (src === null) return { error: 'registry not found' };
    const start = src.indexOf('export const MODULES = [');
    if (start < 0) return { error: 'MODULES array not found' };
    const body = src.slice(start);
    const entries = [];
    let depth = 0;
    let from = -1;
    for (let i = 0; i < body.length; i++) {
        const c = body[i];
        if (c === '{') { if (depth === 1 && from < 0) from = i; depth++; }
        else if (c === '}') {
            depth--;
            if (depth === 1 && from >= 0) { entries.push(body.slice(from, i + 1)); from = -1; }
            if (depth === 0) break;
        } else if (c === '[') depth++;
        else if (c === ']') depth--;
    }
    const field = (block, name) => {
        const m = block.match(new RegExp('\\b' + name + ':\\s*"([^"]+)"'));
        return m ? m[1] : null;
    };
    return {
        modules: entries.map((block) => ({
            id: field(block, 'id'),
            route: field(block, 'route'),
            section: field(block, 'section'),
            navCategory: field(block, 'navCategory'),
            dir: (block.match(/import\("\.\.\/modules\/([^"]+)"\)/) || [])[1] || null
        })).filter((m) => m.id)
    };
}

function listModuleDirs(root) {
    const dir = path.join(root, 'web/dashboard/src/modules');
    try {
        return fs.readdirSync(dir, { withFileTypes: true })
            .filter((e) => e.isDirectory())
            .map((e) => e.name)
            .sort();
    } catch { return []; }
}

function readDoorTools() {
    try {
        const mcp = require(path.join(ROOT, 'lib/mcp'));
        const tools = typeof mcp.listTools === 'function' ? mcp.listTools() : [];
        return new Set(tools.map((t) => (typeof t === 'string' ? t : t && t.name)).filter(Boolean));
    } catch { return null; }
}

function moduleSource(root, dir) {
    const base = path.join(root, 'web/dashboard/src/modules', dir);
    const files = [];
    const walk = (d) => {
        let entries = [];
        try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
        for (const e of entries) {
            const p = path.join(d, e.name);
            if (e.isDirectory()) walk(p);
            else if (/\.(tsx?|jsx?)$/.test(e.name)) files.push(p);
        }
    };
    walk(base);
    return files.map(read).filter((s) => s !== null).join('\n');
}

function doorCalls(source) {
    const out = new Set();
    const re = /\bexec\(\s*"([a-zA-Z0-9_]+)"/g;
    let m;
    while ((m = re.exec(source))) out.add(m[1]);
    return out;
}

function readPins(root) {
    const dir = path.join(root, 'web/dashboard/test');
    const texts = [];
    let entries = [];
    try { entries = fs.readdirSync(dir); } catch { return texts; }
    for (const name of entries) {
        if (!/\.test\.tsx?$/.test(name)) continue;
        texts.push(read(path.join(dir, name)) || '');
    }
    return texts;
}

/** Every shipped pack's source, joined: the question a row answers is "is this
 *  door verb attacked anywhere in the fleet", not "which pack owns it". */
function readPackRows(root) {
    const dir = path.join(root, 'packs/public');
    const texts = [];
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return ''; }
    for (const e of entries) {
        if (!e.isDirectory()) continue;
        const src = read(path.join(dir, e.name, 'index.mjs'));
        if (src) texts.push(src);
    }
    return texts.join('\n');
}

function readDocs(root, subdir) {
    const dir = subdir ? path.join(root, 'docs', subdir) : path.join(root, 'docs');
    const pages = [];
    const walk = (d) => {
        let entries = [];
        try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
        for (const e of entries) {
            if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
            const p = path.join(d, e.name);
            if (e.isDirectory()) walk(p);
            else if (e.name.endsWith('.md')) pages.push(read(p) || '');
        }
    };
    walk(dir);
    return pages.join('\n');
}

function readCoverage(root) {
    const raw = read(path.join(root, 'labs/dashboard-coverage.json'));
    if (!raw) return null;
    try { return JSON.parse(raw); } catch { return null; }
}

function laneOf(mod) {
    return mod.navCategory || mod.section || 'unfiled';
}

const SANITIZER = /\b(renderMarkdown|sanitize|sanitizeHtml|escapeHtml|DOMPurify|plainDisplay)\b/;
const TOKEN_SHAPE = /\b(ghp_[A-Za-z0-9]{8,}|gho_[A-Za-z0-9]{8,}|sk-[A-Za-z0-9]{12,}|AKIA[0-9A-Z]{12,}|xox[baprs]-[A-Za-z0-9-]{8,})/;
const DESTRUCTIVE = /\bexec\(\s*"([a-zA-Z0-9_]*(?:kill|delete|remove|revoke|purge|reset|wipe|destroy|drop)[a-zA-Z0-9_]*)"/gi;

/** The red-team group, applied to one source blob. Returns {check: {verdict,
 *  evidence}} so a module and an edge team are graded by the same code. */
function redteamChecks(source, opts = {}) {
    const helperSource = opts.helperSource || null;
    const out = {};

    // 1. An HTML sink is safe only when the value is a literal or passes a
    //    named sanitizer/renderer in the same expression.
    const sinks = [];
    const sinkRe = /dangerouslySetInnerHTML=\{\{\s*__html:\s*([^}]+)\}\}/g;
    let m;
    while ((m = sinkRe.exec(source))) {
        const expr = m[1].trim();
        const literal = /^(["'`])[^"'`]*\1$/.test(expr);
        if (!literal && !SANITIZER.test(expr)) sinks.push(expr.slice(0, 60));
    }
    // A sink fed by the server's sanitized lane is a CONTRACT, not a defect -
    // but only while the server keeps sanitizing, so the evidence names it.
    const byServer = sinks.length && opts.serverSanitizes && sinks.every((x) => /\.html\b/.test(x));
    out['html-injection'] = !sinks.length
        ? { verdict: 'pass', evidence: 'no unguarded HTML sink' }
        : (byServer
            ? { verdict: 'justified', evidence: 'the html lane is sanitized at write (functions/lib/lander.ts sanitizeOwnedHtml)' }
            : { verdict: 'open', evidence: 'unsanitized __html: ' + sinks.join(' | ') });

    // 2. target="_blank" without rel=noopener hands the opener to the target.
    const blanks = [];
    const tagRe = /<a\b[\s\S]{0,400}?<\/a>/g;
    while ((m = tagRe.exec(source))) {
        const tag = m[0];
        if (!/target="_blank"/.test(tag)) continue;
        if (!/rel="[^"]*noopener/.test(tag)) blanks.push((tag.match(/href=["'{][^"'}]*/) || ['<a>'])[0]);
    }
    out['blank-rel'] = blanks.length
        ? { verdict: 'open', evidence: 'target=_blank without rel=noopener: ' + blanks.slice(0, 3).join(', ') }
        : { verdict: 'pass', evidence: 'every new-tab link carries rel=noopener' };

    // 3. A storage key without the house namespace collides across properties.
    const keys = [];
    const keyRe = /localStorage\.setItem\(\s*([^,]+),/g;
    while ((m = keyRe.exec(source))) {
        const key = m[1].trim();
        const literalKey = /^["'`](.*)["'`]$/.exec(key);
        if (literalKey) {
            if (!/^(bolete|vant)[-:]/.test(literalKey[1])) keys.push(literalKey[1]);
        } else if (!/KEY\b/.test(key)) keys.push(key);
    }
    out['storage-namespace'] = keys.length
        ? { verdict: 'open', evidence: 'unnamespaced storage key: ' + [...new Set(keys)].slice(0, 3).join(', ') }
        : { verdict: 'pass', evidence: 'storage keys are namespaced (bolete-*)' };

    // 4. An EventSource URL that is not a literal must be protocol-guarded.
    const es = [...source.matchAll(/new EventSource\(\s*([^)]*)\)/g)].map((x) => x[1].trim());
    const guarded = /protocol|startsWith\("http|startsWith\('http|\/\^\[a-z\]\+/.test(source);
    const esOpen = es.filter((e) => !/^["'`]/.test(e) && !/https?:\/\//.test(e) && !guarded);
    out['event-source-url'] = esOpen.length
        ? { verdict: 'open', evidence: 'EventSource URL not literal and no protocol guard: ' + esOpen[0].slice(0, 60) }
        : { verdict: 'pass', evidence: es.length ? es.length + ' EventSource URL(s), guarded' : 'no EventSource' };

    // 5. A raw fetch without a signal can hang the UI on a wedged pod. The
    //    call is read to its own closing paren (depth-aware), and a forwarded
    //    options object counts only when the file actually threads a signal.
    const fetches = [];
    const fetchRe = /\bfetch\(/g;
    while ((m = fetchRe.exec(source))) {
        let depth = 0;
        let end = m.index;
        for (let i = m.index + 5; i < source.length; i++) {
            if (source[i] === '(') depth++;
            else if (source[i] === ')') { depth--; if (depth === 0) { end = i; break; } }
        }
        const call = source.slice(m.index, end + 1);
        const forwarded = /,\s*(init|opts|options|config)\s*\)/.test(call);
        if (!/signal\s*:/.test(call) && !(forwarded && /signal/.test(source))) {
            fetches.push(call.split('\n')[0].trim().slice(0, 60));
        }
    }
    out['fetch-signal'] = fetches.length
        ? { verdict: 'open', evidence: fetches.length + ' fetch call(s) without signal: ' + fetches[0] }
        : { verdict: 'pass', evidence: 'every fetch carries a signal' };

    // 6. A query parameter is attacker-controlled input; it needs a validator.
    const readsSearch = /location\.search/.test(source);
    const validates = /(ALLOWED|PROPERTIES|includes\(|\.test\(|isValid|safeProperty|sanitize|encodeURIComponent)/.test(source);
    out['query-param-trust'] = !readsSearch
        ? { verdict: 'n/a', evidence: 'no query-string read' }
        : (validates ? { verdict: 'pass', evidence: 'query value validated before use' }
            : { verdict: 'open', evidence: 'reads location.search with no validator in the file' });

    // 7. A secret in the client bundle is a secret on the internet.
    const envSecret = source.match(/VITE_[A-Z_]*(?:SECRET|API_KEY|TOKEN)[A-Z_]*/);
    const shape = source.match(TOKEN_SHAPE);
    out['secret-client'] = (envSecret || shape)
        ? { verdict: 'open', evidence: 'client bundle carries a secret: ' + (envSecret || shape)[0] }
        : { verdict: 'pass', evidence: 'no secret-shaped value in client source' };

    // 8. A credential written to a console is a credential in a support bundle.
    const logs = [];
    const logRe = /console\.(?:log|error|warn|info)\(([^\n]*)/g;
    while ((m = logRe.exec(source))) {
        if (/token|secret|password|apiKey|api_key|bearer/i.test(m[1])) logs.push(m[1].trim().slice(0, 60));
    }
    out['token-log'] = logs.length
        ? { verdict: 'open', evidence: 'credential in a log line: ' + logs[0] }
        : { verdict: 'pass', evidence: 'no credential logged' };

    // 9. A session cookie without the three flags is a cookie a script can
    //    read. A cookie built by a named helper is graded where the helper
    //    lives (helperSource), so one audited builder covers every caller.
    const cookies = [];
    const cookieRe = /Set-Cookie["']?\s*:\s*([\s\S]{0,300})/g;
    while ((m = cookieRe.exec(source))) {
        const v = m[1];
        if (/Max-Age=0/.test(v.slice(0, 120))) continue; // a clear is not a session
        const head = v.slice(0, 200);
        const helper = head.match(/^\s*([A-Za-z_$][\w$]*)\s*\(/);
        if (helper && typeof helperSource === 'function') {
            const body = helperSource(helper[1]);
            if (body === null) { cookies.push(helper[1] + '(unresolved)'); continue; }
            const miss = ['HttpOnly', 'Secure', 'SameSite'].filter((f) => !body.includes(f));
            if (miss.length) cookies.push(helper[1] + ' missing ' + miss.join('+'));
            continue;
        }
        const missing = ['HttpOnly', 'Secure', 'SameSite'].filter((f) => !head.includes(f));
        if (missing.length) cookies.push(missing.join('+'));
    }
    out['cookie-flags'] = cookies.length
        ? { verdict: 'open', evidence: 'cookie missing ' + [...new Set(cookies)].join(', ') }
        : { verdict: 'pass', evidence: 'every session cookie carries HttpOnly+Secure+SameSite' };

    // 10. A wildcard CORS header lets any page read the answer.
    const cors = [];
    const corsRe = /Access-Control-Allow-Origin["']?\s*[:,]\s*["'`]?\*["'`]?/g;
    while ((m = corsRe.exec(source))) cors.push(m[0].slice(0, 40));
    out['cors-star'] = cors.length
        ? { verdict: 'open', evidence: 'wildcard CORS: ' + cors[0] }
        : { verdict: 'pass', evidence: 'no wildcard CORS header' };

    // 11. A destructive verb needs a confirm affordance in the same module.
    const destructive = [];
    let d;
    while ((d = DESTRUCTIVE.exec(source))) destructive.push(d[1]);
    const confirms = /confirm\(|window\.confirm|confirming|Confirm |\bModal\b/.test(source);
    out['destructive-confirm'] = !destructive.length
        ? { verdict: 'n/a', evidence: 'no destructive verb' }
        : (confirms ? { verdict: 'pass', evidence: destructive.length + ' destructive verb(s), all behind a confirm' }
            : { verdict: 'open', evidence: 'destructive without confirm: ' + [...new Set(destructive)].slice(0, 3).join(', ') });

    // 12. A raw error object in the tree is how a stack or an internal URL leaks.
    const leaks = [];
    const leakRe = /(?:err|error|e)\.stack|\{JSON\.stringify\((?:err|error|e)\)\}/g;
    while ((m = leakRe.exec(source))) leaks.push(m[0]);
    out['error-leak'] = leaks.length
        ? { verdict: 'open', evidence: 'raw error rendered: ' + leaks[0] }
        : { verdict: 'pass', evidence: 'errors rendered through the plain-text helpers' };

    // 13. The one HTML sink the client trusts is the operator's lander lane.
    //     The trust holds only while the SERVER strips it at write, so this
    //     check grades the write path, not the render.
    const definesSanitizer = /function sanitizeOwnedHtml|sanitizeOwnedHtml\s*=/.test(source);
    if (!definesSanitizer && !/sanitizeOwnedHtml\(/.test(source)) {
        out['sanitizer-wired'] = { verdict: 'n/a', evidence: 'no owned-html lane in this team' };
    } else {
        const wired = /html:\s*sanitizeOwnedHtml\(/.test(source) || /content:\s*\{\s*html:\s*sanitizeOwnedHtml\(/.test(source);
        out['sanitizer-wired'] = wired
            ? { verdict: 'pass', evidence: 'the html lane is stripped on the write path' }
            : { verdict: 'open', evidence: 'sanitizeOwnedHtml exists but the write path does not call it' };
    }

    return out;
}

function build(root) {
    const registry = readRegistry(root);
    if (registry.error) return { error: registry.error };
    const dirs = listModuleDirs(root);
    const door = readDoorTools();
    const pins = readPins(root);
    const packSrc = readPackRows(root);
    const dashboardDocs = readDocs(root, 'dashboard');
    const coverage = readCoverage(root);
    // A cookie builder and the lander sanitizer live in other teams, so the
    // checks resolve them by definition rather than by file adjacency.
    const functionsSrc = [];
    const walkFns = (d) => {
        let entries = [];
        try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
        for (const e of entries) {
            const f = path.join(d, e.name);
            if (e.isDirectory()) walkFns(f);
            else if (/\.ts$/.test(e.name)) functionsSrc.push(read(f) || '');
        }
    };
    walkFns(path.join(root, 'web/dashboard/functions'));
    const fnCorpus = functionsSrc.join('\n');
    const helperSource = (name) => {
        const re = new RegExp('function\\s+' + name + '\\s*\\([^)]*\\)\\s*(?::[^{]{0,80})?\\{([\\s\\S]{0,800})');
        const hit = re.exec(fnCorpus);
        return hit ? hit[1] : null;
    };
    const serverSanitizes = /html:\s*sanitizeOwnedHtml\(/.test(fnCorpus);
    const byModule = new Map();
    for (const m of registry.modules) byModule.set(m.id, m);
    const registryDirs = new Set(registry.modules.map((m) => m.dir).filter(Boolean));
    const routes = new Map();
    for (const m of registry.modules) {
        if (!m.route) continue;
        routes.set(m.route, (routes.get(m.route) || 0) + 1);
    }

    const issues = [];
    const add = (mod, lane, check, verdict, evidence) => {
        issues.push({
            id: mod + ':' + check,
            module: mod,
            lane,
            team: mod,
            check,
            severity: (CHECKS.find((c) => c.id === check) || {}).severity || 'minor',
            verdict,
            evidence
        });
    };

    // A folder with no manifest is a module the frame cannot render; a manifest
    // with no folder is a route that throws on load. Both are blockers.
    for (const dir of dirs) {
        if (!registryDirs.has(dir)) {
            add(dir, 'unfiled', 'manifest', 'open', 'web/dashboard/src/modules/' + dir + ' has no registry entry');
        }
    }

    for (const mod of registry.modules) {
        const lane = laneOf(mod);
        const dir = mod.dir || mod.id;
        const source = mod.dir ? moduleSource(root, mod.dir) : '';

        add(mod.id, lane, 'manifest', registryDirs.has(dir) ? 'pass' : 'open',
            registryDirs.has(dir) ? 'registry row + folder web/dashboard/src/modules/' + dir
                : 'registry row names modules/' + dir + ' but the folder is missing');

        const routeCount = mod.route ? routes.get(mod.route) : 0;
        const routeOk = Boolean(mod.route) && mod.route.startsWith('/') && routeCount === 1;
        add(mod.id, lane, 'route', routeOk ? 'pass' : 'open',
            routeOk ? 'route ' + mod.route : 'route ' + (mod.route || '(none)') + ' is not a unique absolute path');

        const calls = doorCalls(source);
        if (door) {
            const unknown = [...calls].filter((v) => !door.has(v)).sort();
            add(mod.id, lane, 'door-verb', unknown.length ? 'open' : 'pass',
                unknown.length ? 'calls a tool the door does not have: ' + unknown.join(', ')
                    : calls.size + ' door verb(s), all registered');
        }

        if (coverage && coverage.classifications) {
            const guided = Object.keys(coverage.classifications)
                .filter((t) => coverage.classifications[t].module === mod.id && coverage.classifications[t].class === 'guided');
            const unhonoured = guided.filter((t) => !source.includes(t)).sort();
            // A dispatch table (`exec(TABLE[action], ...)`) reaches a verb the
            // literal scan cannot name. That is unproven, not a defect: the
            // census says so instead of guessing in either direction.
            const dynamic = /\bexec\(\s*[A-Za-z_$][\w$]*\s*\[/.test(source);
            add(mod.id, lane, 'guided-honoured', unhonoured.length ? (dynamic ? 'unproven' : 'open') : 'pass',
                unhonoured.length
                    ? (dynamic ? 'dynamic dispatch: not statically provable - ' + unhonoured.join(', ')
                        : 'coverage claims guided with no call site: ' + unhonoured.join(', '))
                    : guided.length + ' guided tool(s), every one referenced');
        }

        const pinned = pins.some((t) => t.includes('modules/' + dir) || t.includes('modules/' + mod.id));
        add(mod.id, lane, 'pin', pinned ? 'pass' : 'open',
            pinned ? 'a vitest pin imports the module' : 'no web/dashboard/test pin imports the module');

        const unattacked = [...calls].filter((v) => !packSrc.includes(v)).sort();
        add(mod.id, lane, 'crashtest', unattacked.length ? 'open' : 'pass',
            unattacked.length ? 'no shipped pack row names: ' + unattacked.join(', ')
                : calls.size + ' door verb(s), each named by a shipped pack');

        const refuses = /\b(error|catch|Refusal|ApiError|isPermissionError)\b/.test(source)
            || /\bToolReadCard\b|\bstate=\{|PodReadState/.test(source);
        add(mod.id, lane, 'refusal', refuses ? 'pass' : 'open',
            refuses ? 'renders the refusal it receives' : 'no refusal surface in the module source');

        // A raw fetch skips the shared client, which is where the property
        // scope, the build stamp and the error model live (lib/api.ts). The
        // pre-connection probes are the one justified case: onboarding and
        // settings test an ORIGIN the session has not bound yet, so exec()
        // cannot address it.
        const rawFetch = /\bfetch\(/.test(source);
        const probe = RAW_FETCH_PROBE.has(mod.id) && /fetch\(\s*origin/.test(source);
        add(mod.id, lane, 'no-raw-fetch', !rawFetch ? 'pass' : (probe ? 'justified' : 'open'),
            !rawFetch ? 'every door call goes through exec()'
                : (probe ? 'pre-connection probe of an unbound origin (exec() cannot address it yet)'
                    : 'calls fetch() directly instead of exec()'));

        // The operator seat (round 185): a WRITING surface must say what a
        // guest sees instead of rendering controls that can only refuse. A
        // read-only module has no seat to declare, so it is not a finding.
        const writes = [...calls].filter((v) => writeVerb(v));
        const seated = /\buseOperatorSeat\b|operator seat|Guest seat|guest seat|not an admin|dashboard admin/.test(source);
        add(mod.id, lane, 'seat', !writes.length ? 'n/a' : (seated ? 'pass' : 'open'),
            !writes.length ? 'read-only: no write verb to gate'
                : (seated ? 'declares its operator/guest seat' : 'writes ' + writes.slice(0, 3).join(', ') + ' with no seat statement'));

        const emptyState = /\bEmptyState\b|emptyText|No data|nothing yet|\.length === 0|length \? /i.test(source);
        add(mod.id, lane, 'empty-state', emptyState ? 'pass' : 'open',
            emptyState ? 'has an explicit empty state' : 'no empty state: an absent pod can render as blank');

        const routeToken = mod.route ? '`' + mod.route + '`' : '';
        const documented = Boolean(mod.route) && dashboardDocs.includes(routeToken);
        add(mod.id, lane, 'docs', documented ? 'pass' : 'open',
            documented ? 'docs/dashboard names ' + routeToken : 'no docs/dashboard page names ' + routeToken);

        for (const [check, row] of Object.entries(redteamChecks(source, { helperSource, serverSanitizes }))) {
            add(mod.id, lane, check, row.verdict, row.evidence);
        }
    }

    // The client infrastructure: the frame, the shared libs and the edge. A
    // module's trust is decided here, so the same red-team group grades it.
    for (const team of EDGE_TEAMS) {
        const source = team.files.map((f) => read(path.join(root, 'web/dashboard', f))).filter(Boolean).join('\n');
        const missing = team.files.filter((f) => !fs.existsSync(path.join(root, 'web/dashboard', f)));
        for (const [check, row] of Object.entries(redteamChecks(source, { helperSource, serverSanitizes }))) {
            add(team.id, team.lane, check, missing.length ? 'open' : row.verdict,
                missing.length ? 'file(s) named but absent: ' + missing.join(', ') : row.evidence);
        }
    }

    issues.sort((a, b) => (a.lane + '/' + a.module + ':' + a.check).localeCompare(b.lane + '/' + b.module + ':' + b.check));
    const open = issues.filter((i) => i.verdict === 'open');
    const byLane = {};
    const byTeam = {};
    for (const i of issues) {
        byLane[i.lane] = byLane[i.lane] || { issues: 0, open: 0 };
        byLane[i.lane].issues++;
        if (i.verdict === 'open') byLane[i.lane].open++;
        byTeam[i.team] = byTeam[i.team] || { issues: 0, open: 0 };
        byTeam[i.team].issues++;
        if (i.verdict === 'open') byTeam[i.team].open++;
    }
    return {
        schema: 1,
        note: 'Dashboard issue census (scripts/dashboard-issues.js). One issue per (module, check). An OPEN issue must be listed in labs/issues/dashboard-baseline.json or the gate fails.',
        lanes: [...new Set(issues.map((i) => i.lane))].sort(),
        counts: {
            modules: registry.modules.length,
            folders: dirs.length,
            issues: issues.length,
            open: open.length,
            byLane,
            byTeam
        },
        issues
    };
}

function renderMarkdown(report, pair) {
    const lines = [];
    lines.push('# Dashboard issues — the new dashboard work as a backlog', '');
    lines.push('Generated by `node scripts/dashboard-issues.js`. Lanes are registry sections (a DEPT), modules are TEAMS, issues are work items.');
    lines.push('');
    lines.push('| | |');
    lines.push('|---|---|');
    lines.push('| modules | ' + report.counts.modules + ' |');
    lines.push('| folders | ' + report.counts.folders + ' |');
    lines.push('| issues | ' + report.counts.issues + ' |');
    lines.push('| open | ' + report.counts.open + ' |');
    lines.push('');
    lines.push('## Lanes (depts)', '');
    lines.push('| lane | issues | open |');
    lines.push('|---|---|---|');
    for (const lane of report.lanes) {
        const c = report.counts.byLane[lane];
        lines.push('| ' + lane + ' | ' + c.issues + ' | ' + c.open + ' |');
    }
    lines.push('');
    const open = report.issues.filter((i) => i.verdict === 'open');
    if (!open.length) {
        lines.push('Every check passes. The backlog is empty.', '');
    } else {
        lines.push('## Open work items, by lane then team', '');
        for (const lane of report.lanes) {
            const rows = open.filter((i) => i.lane === lane);
            if (!rows.length) continue;
            lines.push('### ' + lane + ' (' + rows.length + ')', '');
            const teams = [...new Set(rows.map((r) => r.team))].sort();
            for (const team of teams) {
                lines.push('**' + team + '**', '');
                for (const r of rows.filter((x) => x.team === team)) {
                    lines.push('- `' + r.check + '` [' + r.severity + '] ' + r.evidence);
                }
                lines.push('');
            }
        }
    }
    if (pair && pair.length === 2) {
        lines.push('## Team vs T — ' + pair[0] + ' vs ' + pair[1], '');
        for (const name of pair) {
            const rows = report.issues.filter((i) => i.module === name);
            const openRows = rows.filter((r) => r.verdict === 'open');
            lines.push('### ' + name + ' (' + (rows.length - openRows.length) + '/' + rows.length + ' checks pass)', '');
            for (const r of rows) {
                lines.push('- ' + (r.verdict === 'pass' ? 'PASS' : 'OPEN') + ' `' + r.check + '` — ' + r.evidence);
            }
            lines.push('');
        }
    }
    return lines.join('\n');
}

function seat(report, root) {
    const brain = process.env.VANT_BRAIN || 'dash-issues';
    process.env.VANT_BRAIN = brain;
    const teams = require(path.join(root, 'lib/teams'));
    const find = (list, name) => (list || []).find((r) => r && r.name === name);
    const existingOrg = find(teams.listOrgs(), 'vant-dashboard');
    const org = existingOrg || teams.createOrg('vant-dashboard');
    if (org.error) return { error: 'createOrg: ' + org.error };
    const seats = [];
    for (const lane of report.lanes) {
        const dept = find(teams.listDepts(org.id), lane) || teams.createDept(org.id, lane);
        if (dept.error) return { error: 'createDept ' + lane + ': ' + dept.error };
        const modules = [...new Set(report.issues.filter((i) => i.lane === lane).map((i) => i.team))].sort();
        for (const name of modules) {
            const team = find(teams.listTeams(dept.id), name) || teams.createTeam(dept.id, name);
            if (team.error) return { error: 'createTeam ' + name + ': ' + team.error };
            const open = report.issues.filter((i) => i.team === name && i.verdict === 'open').length;
            seats.push({ lane, dept: dept.id, team: team.id, module: name, open });
        }
    }
    return { brain, org: org.id, depts: report.lanes.length, teams: seats.length, seats };
}

/**
 * `--json` promises "the report on stdout", but `build()` loads lib modules
 * that print at load time (lib/compute.js logs one line per connector), so the
 * report arrived behind a wall of `[COMPUTE]` chatter and no caller could
 * JSON.parse it. In `--json` mode stdout carries the report alone: whatever the
 * build writes goes to stderr instead.
 */
function withStdoutCaptured(fn) {
    const original = process.stdout.write.bind(process.stdout);
    const captured = [];
    process.stdout.write = (chunk, enc, cb) => {
        captured.push(typeof chunk === 'string' ? chunk : String(chunk));
        if (typeof cb === 'function') cb();
        return true;
    };
    try {
        return fn();
    } finally {
        process.stdout.write = original;
        if (captured.length > 0) process.stderr.write(captured.join(''));
    }
}

function main() {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.error) { console.error(opts.error); process.exit(2); }
    if (opts.help) {
        console.log('node scripts/dashboard-issues.js [--check] [--json] [--seat] [--pair a,b]');
        process.exit(0);
    }
    const report = opts.json ? withStdoutCaptured(() => build(ROOT)) : build(ROOT);
    if (report.error) { console.error(report.error); process.exit(2); }

    const open = report.issues.filter((i) => i.verdict === 'open');
    const openIds = open.map((i) => i.id).sort();

    if (opts.check) {
        const baseline = read(opts.baseline ? path.resolve(opts.baseline) : BASELINE);
        if (!baseline) {
            console.error('no baseline at labs/issues/dashboard-baseline.json — run without --check to write one');
            process.exit(2);
        }
        let accepted = [];
        try { accepted = JSON.parse(baseline).accepted || []; } catch { accepted = []; }
        const acceptedSet = new Set(accepted);
        const fresh = openIds.filter((id) => !acceptedSet.has(id));
        const stale = accepted.filter((id) => !openIds.includes(id));
        if (fresh.length || stale.length) {
            console.error('DASHBOARD ISSUES: FAIL');
            for (const id of fresh) console.error('  NEW  ' + id);
            for (const id of stale) console.error('  FIXED/STALE ' + id + ' (remove it from the baseline)');
            process.exit(1);
        }
        console.log('DASHBOARD ISSUES: PASS (' + openIds.length + ' accepted open issue(s), 0 new)');
        return;
    }

    fs.mkdirSync(OUT_DIR, { recursive: true });
    fs.writeFileSync(path.join(OUT_DIR, 'dashboard.json'), JSON.stringify(report, null, 2) + '\n');
    fs.writeFileSync(path.join(OUT_DIR, 'dashboard.md'), renderMarkdown(report, opts.pair) + '\n');
    if (!fs.existsSync(BASELINE)) {
        fs.writeFileSync(BASELINE, JSON.stringify({
            schema: 1,
            note: 'The accepted dashboard backlog. An open issue not listed here fails `node scripts/dashboard-issues.js --check`; a listed issue that is fixed must be removed in the same change.',
            accepted: openIds
        }, null, 2) + '\n');
    }

    if (opts.seat) {
        const chart = seat(report, ROOT);
        if (chart.error) { console.error(chart.error); process.exit(2); }
        if (opts.json) console.log(JSON.stringify({ report: report.counts, chart }, null, 2));
        else console.log('SEATED in brain "' + chart.brain + '": org ' + chart.org + ', ' + chart.depts + ' dept(s), ' + chart.teams + ' team(s)');
        return;
    }

    if (opts.json) { console.log(JSON.stringify(report, null, 2)); return; }
    console.log('dashboard issues: ' + report.counts.issues + ' (' + report.counts.open + ' open) across ' +
        report.lanes.length + ' lane(s), ' + report.counts.modules + ' module(s)');
    for (const lane of report.lanes) {
        const c = report.counts.byLane[lane];
        console.log('  ' + lane.padEnd(10) + String(c.issues).padStart(4) + ' issues, ' + String(c.open).padStart(3) + ' open');
    }
}

if (require.main === module) main();

module.exports = { build, readRegistry, doorCalls, CHECKS, laneOf, _redteamChecks: redteamChecks, INFRA_LANES: [...new Set(EDGE_TEAMS.map((t) => t.lane))] };
