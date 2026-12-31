#!/usr/bin/env node
/**
 * Surface consistency checker (Wave OSS-C, labs/prd-oss.md)
 *
 * The public layer is the project's second codebase; this checker is its
 * test run. It mechanically verifies that what the docs ADVERTISE exists
 * in the code — the "no phantom endpoints" rule — plus a few specific
 * regressions already caught by hand:
 *
 *   1. MCP tools named in AGENTS.md resolve to registered mcp methods
 *   2. The MCP HTTP surface advertised is the one that exists
 *      (/mcp/exec, /tools, /health — and NOT the phantom /rpc)
 *   3. Env vars documented in SECURITY.md exist in lib/config.js or lib/
 *   4. Community docs never link the wrong repo (dhaupin/<x> links must
 *      be known-good repos)
 *   5. GitHub community files exist (SUPPORT, SECURITY, CONTRIBUTING,
 *      CODE_OF_CONDUCT)
 *   6. (Wave OSS-B) Single-source facts agree across contributing
 *      surfaces: the same commit-format and test commands appear in
 *      both; each file carries a canonical-source marker; the front
 *      door stays short (a proxy for "didn't regrow into a full guide")
 *   7. (Wave OSS-B) AGENTS.md CLI claims resolve to bin/ or the
 *      dispatcher; brain-layout mentions are current (multi-brain)
 *   8. (Wave OSS-C) CLI claims registry: EVERY `vant <verb>` claim in
 *      docs/reference/cli.md resolves to bin/<verb>.js, a dispatcher
 *      route in bin/vant.js, or a documented inline handler
 *   9. (Wave OSS-C) MCP claims registry: every tool documented in
 *      docs/reference/mcp-tools.md is registered in lib/mcp.js
 *  10. (gap pass) Help registry: every verb bin/vant.js ROUTES answers
 *      `vant help <verb>` with its own usage row (bin/help.js). A routed
 *      verb with no row silently printed the whole list - the command
 *      existed but nobody could learn it from the help door.
 *  11. (gap pass) Flag registry: every command-shaped `vant <verb> --flag`
 *      in docs/ must exist in the bin that verb routes to. A bin FILE is
 *      not a flag: docs/reference/cli.md documented a whole `--encrypt /
 *      --decrypt / --keygen` API for `vant encrypt` (real verbs: encrypt /
 *      decrypt / key) and `--elevate / --status / --revoke` for `vant sudo`
 *      (real: sudo status, sudo template apply). Asking for those flags got
 *      `Usage: vant <cmd> <command>` and exit 2.
 *
 * Exit 0 = consistent; exit 1 = a claim broke (printed loudly).
 * CI: runs in test.yml beside check-docs-links/style. Local: node
 * scripts/check-surface-consistency.js
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
let failures = 0;

function read(rel) {
    return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

function check(name, cond, detail) {
    if (cond) {
        console.log('  ✓ ' + name);
    } else {
        failures++;
        console.log('  ✗ ' + name + (detail ? ' — ' + detail : ''));
    }
}

// ---------- 1. MCP tools advertised in AGENTS.md exist ----------
const agentsDoc = read('AGENTS.md');
const mcpSource = read('lib/mcp.js');

// The agent-crew tools the Multi-Agent section advertises (must be
// registered _methods entries, not just words in a doc).
for (const tool of ['agent_spawn', 'agent_list', 'agent_kill']) {
    const inDoc = new RegExp('\\| `' + tool + '`').test(agentsDoc) || new RegExp("method: '" + tool + "'").test(agentsDoc);
    const inCode = new RegExp("_methods\\.set\\('" + tool + "'").test(mcpSource);
    check('MCP tool advertised + registered: ' + tool, inDoc && inCode,
        inDoc ? 'missing from lib/mcp.js' : 'missing from AGENTS.md');
}

// The old phantom names must never come back.
for (const phantom of ['brain_agent_spawn', 'brain_agent_list', 'brain_agent_kill']) {
    check('phantom tool retired: ' + phantom, !agentsDoc.includes(phantom),
        'AGENTS.md still documents ' + phantom + ' (no such method)');
}

// ---------- 2. The advertised HTTP surface is the real one ----------
check('MCP exec door: /mcp/exec documented', agentsDoc.includes('/mcp/exec'));
check('MCP exec door: /mcp/exec implemented', mcpSource.includes("req.url === '/mcp/exec'"));
check('tools listing: /tools documented + implemented', agentsDoc.includes('/tools') && mcpSource.includes("req.url === '/tools'"));
check('phantom route /rpc absent from docs', !/\brpc['"`]/.test(agentsDoc.replace(/["'`]rpc["'`]/g, '')) && !agentsDoc.includes('/rpc'),
    'AGENTS.md still advertises /rpc (never existed)');

// ---------- 3. Env vars documented in SECURITY.md exist ----------
const securityDoc = read('.github/SECURITY.md');
const envClaims = [...securityDoc.matchAll(/([A-Z][A-Z0-9_]{3,})/g)]
    .map((m) => m[1])
    .filter((v) => v.startsWith('VANT_'));
const configSource = read('lib/config.js') + read('lib/webhooks.js');
for (const env of new Set(envClaims)) {
    check('env var documented + real: ' + env, configSource.includes(env),
        'SECURITY.md documents ' + env + ' but no lib/ code reads it');
}

// ---------- 4. Community links point at the right repo ----------
const communityFiles = [
    'docs/getting-started/contributing.md',
    'docs/getting-started/faq.md',
    '.github/SUPPORT.md',
    'CONTRIBUTING.md'
];
for (const rel of communityFiles) {
    const src = read(rel);
    const bad = [...src.matchAll(/github\.com\/dhaupin\/(?!vant\b)(discussions|issues|pulls)/g)].map((m) => m[0]);
    check('no wrong-repo links in ' + rel, bad.length === 0, bad.join(', '));
}

// ---------- 5. Community doors exist ----------
for (const rel of ['.github/SUPPORT.md', '.github/SECURITY.md', 'CONTRIBUTING.md', 'CODE_OF_CONDUCT.md']) {
    check('community file exists: ' + rel, fs.existsSync(path.join(ROOT, rel)));
}

// ---------- 6. (Wave OSS-B) single sources of truth ----------
// The contribution flow has ONE full guide (docs/) and ONE short front
// door (root CONTRIBUTING.md). Shared facts must agree; each file must
// declare its role; the door must stay a door.
const contribRoot = read('CONTRIBUTING.md');
const contribDocs = read('docs/getting-started/contributing.md');

// Canonical-source markers (the "every surface names its source" rule).
check('root CONTRIBUTING.md declares itself the front door', /Canonical source note/i.test(contribRoot) && /docs\/getting-started\/contributing\.md/.test(contribRoot));
check('docs contributing guide declares itself canonical', /Canonical source note/i.test(contribDocs));

// Shared facts agree across both surfaces.
const sharedFacts = [
    ['commit format `type: description`', /type: description/.test(contribRoot) || false],
    ['agent commit format `agent-name:`', /agent-name/.test(contribRoot)],
    ['discussions door', contribRoot.includes('github.com/dhaupin/vant/discussions')],
    ['private vulnerability door', contribRoot.includes('/security/advisories/new')],
    ['security never via public issue', /never a public issue|Do not open a public issue/i.test(contribRoot) || /SECURITY\.md/.test(contribRoot)]
];
for (const [fact, ok] of sharedFacts) {
    check('shared fact in front door: ' + fact, ok);
}
const docsFacts = [
    ['commit format `type: description`', /type: description/.test(contribDocs)],
    ['agent pass format cross-reference', /agent-name/.test(contribDocs)]
];
for (const [fact, ok] of docsFacts) {
    check('shared fact in full guide: ' + fact, ok);
}

// The door stays a door: drift proxy is line count (full guide is ~150+;
// the front door drifted once already at 97 lines of full-guide content).
const rootLines = contribRoot.split('\n').length;
check('root CONTRIBUTING.md stays a front door (<= 80 lines)', rootLines <= 80,
    rootLines + ' lines — content leaked back in; move it to the docs guide');

// The two must LINK to each other (convergence, not duplication).
check('front door links the canonical guide', /docs\/getting-started\/contributing\.md/.test(contribRoot));

// ---------- 7. (Wave OSS-B) AGENTS.md <-> agent-onboarding alignment ----------
// AGENTS.md (the agent interface) and docs/getting-started/
// agent-onboarding.md (the human-readable loop doc) describe the same
// machine from two sides. The commands AGENTS.md advertises must exist
// in bin/ or the dispatcher; the brain-layout facts must agree.
const onboardDoc = read('docs/getting-started/agent-onboarding.md');
const vantRouter = read('bin/vant.js');

// Shared claim set for the CLI registries: AGENTS.md claims (section 7)
// and cli.md claims (section 8) resolve against the SAME reality (bin/
// + dispatcher) and are deduped together — one claim, one check.
const seenCliVerbs = new Set();

// Every `vant x` table row in AGENTS.md must resolve to bin/<x>.js or
// a dispatcher route.
const claimedCmds = [...agentsDoc.matchAll(/^\| `vant ([a-z-]+)`/gm)].map((m) => m[1]);
const seen = new Set();
for (const cmd of claimedCmds) {
    if (seen.has(cmd)) continue;
    seen.add(cmd);
    const binExists = fs.existsSync(path.join(ROOT, 'bin', cmd + '.js'));
    const routed = new RegExp("^\\s*" + cmd + ": '").test(vantRouter, 'm');
    check('AGENTS.md CLI claim resolves: vant ' + cmd, binExists || routed,
        'no bin/' + cmd + '.js and no dispatcher route');
}

// Brain layout: both docs must use the multi-brain layout paths (a
// stale flat-layout mention in either is a regression).
for (const [name, src] of [['AGENTS.md', agentsDoc], ['agent-onboarding.md', onboardDoc]]) {
    const flatLayout = /models\/private\/[a-z-]+\.md/.test(src);
    check('brain layout current in ' + name, !flatLayout,
        'mentions flat pre-0.9 layout models/private/<file>.md');
}
check('onboarding doc teaches migrate --status', onboardDoc.includes('vant migrate --status'));
check('AGENTS.md multi-brain layout matches onboarding', agentsDoc.includes('models/private/<brain>/') && onboardDoc.includes('models/public/<brain>/'));

// ---------- 8. (Wave OSS-C) CLI claims registry: docs/reference/cli.md ----------
// The PRD's claim: cli.md carries hundreds of `vant <verb>` references
// against 100+ bin/ files; nothing mechanical verified the mapping.
// EVERY distinct verb claimed in the CLI reference must resolve to:
//   bin/<verb>.js, a COMMANDS route in bin/vant.js (incl. the inline
//   all-mode handlers mcp/api/all + the special null handler), or an
//   internal command invoked by another bin/ file (documented as such).
const cliDoc = read('docs/reference/cli.md');
// Inline handlers in bin/vant.js that never appear in COMMANDS: the
// `if (!script)` block (version/distributed/mcp/api/all), the headless
// route, and the learn/remember and address/locate guards before the
// dispatcher.
const INLINE_HANDLERS = new Set(['version', 'distributed', 'mcp', 'api', 'all', 'headless', 'learn', 'remember', 'address', 'locate']);
// 'headless' rides the same inline block (bin/vant.js: `cmd === 'mcp' ||
// cmd === 'api' || cmd === 'all' || cmd === 'headless'`) - the pass-210
// serving pod front door was documented (cli.md 2 rows) but never added
// to this hand-verified inventory.
const cliVerbs = [...cliDoc.matchAll(/\bvant ([a-z][a-z0-9-]*)\b/g)]
    .map((m) => m[1])
    .filter((v) => v.length > 1); // drop doc placeholder vars ('a' etc.)
for (const verb of new Set(cliVerbs)) {
    if (seenCliVerbs.has(verb)) continue;
    seenCliVerbs.add(verb);
    if (INLINE_HANDLERS.has(verb)) continue;
    const binExists = fs.existsSync(path.join(ROOT, 'bin', verb + '.js'));
    // 'm' flag: ^ must match LINE starts — bin/vant.js's COMMANDS table
    // is one entry per line ('    hybrid: \'hybrid-sync.js\','); quoted keys
    // ('islands-boot': …) are routes too.
    const routed = new RegExp("^\\s+['\"]?" + verb + "['\"]?\\s*:", 'm').test(vantRouter);
    // (gap pass) The route is the claim. A bin file with no COMMANDS row is
    // unreachable from `vant <verb>`, which is exactly what the docs promise.
    check('CLI claim resolves: vant ' + verb, routed,
        binExists ? 'bin/' + verb + '.js exists but bin/vant.js never routes it' : 'no bin/' + verb + '.js and no COMMANDS route in bin/vant.js');
}

// ---------- 9. (Wave OSS-C) MCP claims registry: docs/reference/mcp-tools.md ----------
// Every tool documented in the MCP reference must be a registered
// _methods entry in lib/mcp.js. (The inverse direction — tools that
// exist but are undocumented — is a docs-completeness gap, tracked in
// prd-oss.md; the checker enforces the phantom direction, where a doc
// claim breaks a newcomer.)
const mcpDoc = read('docs/reference/mcp-tools.md');
const mcpToolClaims = [...mcpDoc.matchAll(/### ([a-z][a-z0-9_]+)\b/g)].map((m) => m[1]);
for (const tool of new Set(mcpToolClaims)) {
    const registered = new RegExp("_methods\\.set\\('" + tool + "'").test(mcpSource);
    check('MCP tool documented + registered: ' + tool, registered,
        'docs/reference/mcp-tools.md documents ' + tool + ' but lib/mcp.js never registers it');
}

// ---------- 10. (gap pass) Help registry: routed verbs answer `vant help <verb>` ----------
// bin/help.js is the per-command help door (`vant help <verb>`). A routed verb
// with no row there fell through to the FULL list, so the command existed but
// its usage was unlearnable. The 2026-12-04 census found 14 (play, relay,
// traveler, carrier, era, keys, notices, universe, scenario, export, trace,
// tempo, leisure, guest) and they are rows now.
const helpSource = read('bin/help.js');
const helpEntries = new Set([...helpSource.matchAll(/^\s{4}['"]?([a-zA-Z0-9-]+)['"]?\s*:\s*\{/gm)].map((m) => m[1]));
const routerCommands = vantRouter.slice(vantRouter.indexOf('const COMMANDS'), vantRouter.indexOf('};', vantRouter.indexOf('const COMMANDS')));
const inlineMatch = vantRouter.match(/const _inlineCommands = new Set\(\[([^\]]*)\]\)/);
const inlineHelpVerbs = inlineMatch ? [...inlineMatch[1].matchAll(/'([a-z][a-z0-9-]*)'/g)].map((m) => m[1]) : [];
const helpIndexVerbs = new Set([
    ...[...routerCommands.matchAll(/^\s+['"]?([a-z][a-z0-9-]*)['"]?\s*:/gm)].map((m) => m[1]),
    ...inlineHelpVerbs,
    ...INLINE_HANDLERS,
    'help', 'version'
]);
for (const verb of helpIndexVerbs) {
    check('help row exists for routed verb: vant ' + verb, helpEntries.has(verb),
        'bin/vant.js routes it but bin/help.js has no row — `vant help ' + verb + '` prints the whole list');
}

// ---------- 11. (gap pass) Flag registry: documented flags exist in the bin ----------
// Command-shaped lines only (a fenced command line or the first cell of a table
// row), so prose that happens to mention a flag is never misattributed. The
// verb resolves through the dispatcher's own table, so a routed alias is graded
// against the bin it actually runs.
const routeTargets = new Map([...routerCommands.matchAll(/^\s+['"]?([a-z][a-z0-9-]*)['"]?\s*:\s*'([A-Za-z0-9._-]+\.js)'/gm)].map((m) => [m[1], m[2]]));
// Flags the DISPATCHER handles before any bin runs (bin/vant.js --brain, and
// the built-ins every CLI honours).
const GLOBAL_FLAGS = new Set(['brain', 'help', 'h', 'version', 'v']);
const FLAG_DISPOSITIONS = {}; // `verb --flag`: reason (empty: none needed)

function walkDocs(dir, acc) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walkDocs(p, acc);
        else if (e.name.endsWith('.md')) acc.push(p);
    }
    return acc;
}

let flagRefs = 0;
const flagFiles = [path.join(ROOT, 'README.md'), ...walkDocs(path.join(ROOT, 'docs'), [])];
for (const file of flagFiles) {
    const rel = path.relative(ROOT, file).split(path.sep).join('/');
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const m = /^\s*(?:\$\s+)?vant\s+([a-z][a-z0-9-]*)(.*)$/.exec(line) ||
                  /^\|\s*`vant\s+([a-z][a-z0-9-]*)([^`]*)`/.exec(line);
        if (!m) continue;
        const verb = m[1];
        const target = routeTargets.get(verb) || (fs.existsSync(path.join(ROOT, 'bin', verb + '.js')) ? verb + '.js' : null);
        if (!target) continue; // an unrouted verb is section 8's finding, not this one
        let src;
        try { src = fs.readFileSync(path.join(ROOT, 'bin', target), 'utf8'); } catch { continue; }
        for (const flag of [...m[2].matchAll(/(?<![\w-])--([a-z][a-z0-9-]*)/g)].map((x) => x[1])) {
            flagRefs++;
            if (GLOBAL_FLAGS.has(flag)) continue;
            if (src.includes('--' + flag)) continue;
            if (FLAG_DISPOSITIONS[verb + ' --' + flag]) continue;
            check('documented flag exists: vant ' + verb + ' --' + flag + ' (' + rel + ':' + (i + 1) + ')', false,
                'bin/' + target + ' never mentions --' + flag + ' — document the real verb or ship the flag');
        }
    }
}
check('flag registry scanned the docs', flagRefs > 50, flagRefs + ' command-shaped flag references found (expected the full CLI reference)');

// Help cards are also a user-facing command surface. Validate every
// `vant <verb> --flag` named in bin/help.js (cards and banner examples)
// against that verb's real source, plus command names in usage lines.
function binText(file) {
    try { return fs.readFileSync(path.join(ROOT, 'bin', file), 'utf8'); } catch { return ''; }
}
let helpFlagRefs = 0;
const helpLines = helpSource.split('\n');
for (let i = 0; i < helpLines.length; i++) {
    const line = helpLines[i];
    if (/^\s*(?:\/\/|\*)/.test(line)) continue;
    const text = line.replace(/\\n/g, ' ');
    for (const ref of text.matchAll(/\bvant\s+([a-z][a-z0-9-]*)\b/g)) {
        const verb = ref[1];
        if (!helpIndexVerbs.has(verb)) continue;
        const tail = text.slice(ref.index + ref[0].length);
        const next = tail.search(/\bvant\s+[a-z][a-z0-9-]*\b/);
        const rest = next === -1 ? tail : tail.slice(0, next);
        const segment = rest.split(/[`'"]/)[0];
        let src;
        if (routeTargets.has(verb)) src = binText(routeTargets.get(verb));
        else if (verb === 'version' || verb === 'help') src = vantRouter;
        else {
            src = vantRouter + '\n' + binText(verb + '.js');
        }
        for (const fm of segment.matchAll(/(?<![\w-])--([a-z][a-z0-9-]*)/g)) {
            const flag = fm[1];
            helpFlagRefs++;
            if (GLOBAL_FLAGS.has(flag)) continue;
            if (src.includes('--' + flag)) continue;
            check('help-card flag exists: bin/help.js:' + (i + 1) + ' vant ' + verb + ' --' + flag, false,
                'bin/help.js names --' + flag + ' for vant ' + verb + ' but the command source never mentions it');
        }
    }
    if (/^\s*usage:\s*/.test(line)) {
        for (const um of text.matchAll(/\bvant\s+([a-z][a-z0-9-]*)\b/g)) {
            const verb = um[1];
            if (!helpIndexVerbs.has(verb)) {
                check('help-card usage command exists: bin/help.js:' + (i + 1) + ' vant ' + verb, false,
                    'bin/help.js usage names a command bin/vant.js does not route');
            }
        }
    }
}
check('help-card flag registry scanned bin/help.js', helpFlagRefs > 20, helpFlagRefs + ' help-card flag references found');

// ---------- verdict ----------
console.log('');
if (failures > 0) {
    console.log('SURFACE CONSISTENCY: ' + failures + ' broken claim(s). Fix the docs or ship the code — one of the two.');
    process.exit(1);
}
console.log('SURFACE CONSISTENCY: all advertised claims resolve to reality.');
