#!/usr/bin/env node
// lib/vaf is required at the cmd check below, not here: loading it hydrates
// config/sandbox/brain/storage, which the in-process built-ins never use.
const version = require('../lib/version');
/**
 * vant CLI - Command aliases
 *
 * Usage: vant <command> [args]
 *
 * Commands:
 *   vant start        - Migrate, seed, then health (sync with --sync)
 *   vant start --distributed - Start as distributed agent node
 *   vant sync         - Pull/push brain from/to GitHub
 *   vant health       - System diagnostics and model check
 *   vant load         - Load brain files (md, json, yaml, yml, txt)
 *   vant run          - Quickstart stub (use start or node)
 *   vant test         - Run build tests
 *   vant changelog    - View recent changes
 *   vant summary      - Session summary - memory, state, stats
 *   vant watch        - Monitor GitHub for changes (poll)
 *   vant help         - Show help (this command)
 *   vant setup        - Interactive setup wizard
 *   vant update       - Check for new Vant releases
 *   vant rate         - Show local QoS rate limiter
 *   vant bump         - Bump version, commit, and tag release
 *   vant docs         - Stamp docs version or serve locally
 *   vant node         - Run as persistent node (MCP and/or opt-in polling)
 *   vant mcp          - Run MCP server for AI tools
 *   vant play         - Drive a world through the gamestruct lane (L1)
 */

const { spawn } = require('child_process');
const path = require('path');

// Load .env before any config/brain module reads the environment. `init` is
// skipped so its own secret minting writes the file first.
const _rawArgs = process.argv.slice(2);
const _rawVerb = _rawArgs[0] === '--brain' ? _rawArgs[2]
    : (_rawArgs[0] && _rawArgs[0].startsWith('--brain=') ? _rawArgs[1] : _rawArgs[0]);
if (_rawVerb !== 'init') require('../lib/primitives').loadEnvFile();

const { alignCommandRows, boxTitle } = require('../lib/cli-text');

const BIN_DIR = __dirname;

// DISTRIBUTED: Start as distributed agent node
async function distributed(args) {
    console.log(boxTitle('Vant Distributed Agent Node', { leftPad: 4 }).join('\n'));
    
    const vant = require('../lib/vant');
    
    // Initialize as distributed
    console.log('\n→ Initializing OS...');
    vant.init({ distributed: true, layers: { registry: true, consensus: true } });
    
    // Register this node
    const registry = vant.registry();
    const nodeId = 'agent_' + Math.random().toString(36).slice(2, 8);
    registry.register({ name: nodeId, host: 'localhost', port: 3100, status: 'alive' });
    console.log('✓ Registered:', nodeId);
    
    // Check peers (if any)
    const peers = registry.discover();
    console.log('✓ Discovered peers:', peers.length);
    
    // Ready for consensus
    const c = vant.consensus();
    const stats = c.getStats();
    console.log('✓ Consensus:', stats.total, 'votes');
    
    console.log(`\n🤖 Distributed Agent Ready!\n`);
    console.log('  Registry:', nodeId);
    console.log('  Peers:   ', peers.length);
    console.log('  Consensus:', stats.total, 'votes\n');
    
    return { nodeId, peers, status: 'ready' };
}

// CLI commands
const COMMANDS = {
    // Core
    start: 'start.js',
    sync: 'sync.js',
    health: 'health.js',
    load: 'load.js',
    run: 'run.js',
    test: 'test-core.js',
    
    // Distributed
    distributed: null,  // Special handler
    
    // Server
    server: 'server.js',
    
    // Changelog & docs
    changelog: 'changelog.js',
    docs: 'docs.js',
    
    // Utilities
    summary: 'summary.js',
    update: 'update.js',
    watch: 'watch.js',
    bump: 'bump.js',
    
    // Help & info
    help: 'help.js',
    
    // Server modes
    node: 'node.js',

    // All-mode servers (via vant.startFull)
    mcp: null,  // handled inline
    api: null,  // handled inline
    all: null,  // handled inline
    
    // The world lane (gamestruct: observe/act/wait_for/events/see)
    play: 'play.js',

    // Onboarding
    onboard: 'onboard.js',
    
    // Settings
    setup: 'setup.js',
    rate: 'rate.js',
    
    // Branching
    resolution: 'resolution.js',
    succession: 'succession.js',
    
    // Advanced
    bot: 'bot.js',
    compress: 'compress.js',
    
    // Brain
    stego: 'stego.js',
    
    // Automation
    prune: 'prune.js',
    repos: 'repos.js',
    hybrid: 'hybrid-sync.js',
    search: 'search.js',
    rerank: 'rerank.js',
    validate: 'validate.js',
    
    // Ghost in the Machine
    boot: 'boot.js',
    
    // Islands (componentized brain)
    islands: 'islands.js',
    
    // Relay (the headless Mode R posture - prd-relay.md v0.2 §1.1)
    relay: 'relay.js',
    // The Traveler + its certified letter (passes 255-261; cli.md §table)
    traveler: 'traveler.js',
    // The carrier lanes (roster/plates/encode/decode — the ops surface for
    // the certified letter's transport lanes)
    carrier: 'carrier.js',
    
    // Brain lock management
    lock: 'lock.js',
    
    // Config get/set
    config: 'config.js',

    // MCP tool tiers: the effective external surface (vant#684)
    tools: 'tools.js',
    
    // Brain horcrux (backup/restore)
    horcrux: 'horcrux.js',

    // The resume contract (vant#792 req 4): what a resuming agent reads first
    resume: 'resume.js',
    
    // Era — the resumable incarnation ledger (issues #177-#179)
    era: 'era.js',
    
    // Brain layout migrations (prd-storage.md)
    migrate: 'migrate.js',
    
    // Storage WAL crash recovery (prd-storage.md)
    wal: 'wal.js',
    
    // Storage mirror replication (prd-storage.md)
    mirror: 'mirror.js',
    
    // Remote storage connectors — S3/R2/MinIO/B2 (prd-storage.md)
    s3: 's3.js',
    
    // Agent spawning
    spawn: 'agent-spawner.js',
    
    // Audit & Metrics
    audit: 'audit.js',
    // The rotated-ledger archive inspector (bin/audit-ledger.js, pass 118).
    // Documented in cli.md since it landed (a table row AND four examples),
    // but never in this table, so `vant audit-ledger` answered "Unknown
    // command" for months (usability pass, 2026-12-04). Distinct from
    // `vant audit`, which reads the LIVE ledger.
    'audit-ledger': 'audit-ledger.js',
    // Right to erasure against the immutable trail (vant#667, lane legal): the
    // brain file is erased and one `legal:erase` tombstone is appended, so the
    // chain stays whole. See docs/security/erasure.md.
    erase: 'erase.js',
    // Data subject access (vant#668, lane legal): export every category, or
    // delete through the eraser and sign a receipt a third party can verify.
    // See docs/legal/subject-access.md.
    subject: 'subject.js',
    clean: 'clean.js',

    // Conformance evidence bundles (vant#566): build a dated, hashed bundle
    // from what this brain recorded, or re-check one (`--verify`).
    conform: 'conform.js',
    
    // Branch management
    branch: 'branch-manager.js',
    
    // System utilities
    canvas: 'canvas.js',
    compute: 'compute.js',
    embed: 'embed.js',
    format: 'format.js',
    metrics: 'metrics.js',
    rls: 'rls.js',
    system: 'system.js',
    
    // Brain & Geometry
    brain: 'brain.js',
    geometry: 'geometry.js',
    
    // Additional utilities
    teams: 'teams.js',
    governance: 'governance.js',
    
    // Ecosystem management
    skills: 'skills.js',
    cache: 'cache.js',
    cron: 'cron.js',
    connector: 'connector.js',
    lineage: 'lineage.js',
    remote: 'remote.js',
    
    // System operations
    msg: 'msg.js',
    nodes: 'nodes.js',
    storage: 'storage.js',
    encrypt: 'encrypt.js',
    
    // Additional system
    schema: 'schema.js',
    event: 'event.js',
    // The event-BUS observability door (bin/events.js: tail/enable/disable/
    // stats over the session sink). Distinct from `vant event`, which is the
    // one named event contract's own CLI. Also documented-but-unrouted until
    // the usability pass (2026-12-04).
    events: 'events.js',
    network: 'network.js',
    theme: 'theme.js',
    
    // System utilities
    auth: 'auth.js',
    citations: 'citations.js',
    consensus: 'consensus.js',
    framework: 'framework.js',
    habitat: 'habitat.js',
    legal: 'legal.js',
    qos: 'qos.js',
    rules: 'rules.js',
    runop: 'runop.js',
    sandbox: 'sandbox.js',
    security: 'security.js',
    shell: 'shell.js',
    stream: 'stream.js',
    sudo: 'sudo.js',
    telegram: 'telegram.js',
    tmp: 'tmp.js',
    vaf: 'vaf.js',
    
    // Core modules
    // NOTE: api.js is intentionally NOT routed here. `api` stays with the
    // all-mode inline handler below (startFull mode 'api') — a later
    // `api: 'api.js'` key in this object literal used to shadow it silently
    // (duplicate-key footgun). bin/api.js remains reachable for utilities
    // (status/routes/call/docs) via its documented direct invocation.
    agents: 'agents.js',
    keys: 'keys.js',          // vote-signing identity: list/show/rotate (lib/agent-keys)
    key: 'key.js',            // at-rest key escrow: split/recover (vant#629)
    error: 'error.js',
    escrow: 'escrow.js',
    // (vant#631) model provenance: pin/list/verify over lib/model-provenance
    model: 'model.js',
    nature: 'nature.js',
    agora: 'agora.js',
    genesis: 'genesis.js',
    mesh: 'mesh-status.js',
    notices: 'notices.js',
    universe: 'universe.js',
    scenario: 'scenario.js',   // (Wave U3) governance scenario playbook (prd-universe.md)
    export: 'export.js',       // (Wave U5) provenance/compliance bundle (prd-universe.md)

    // Advertised in help but previously unrouted (pass 16 gap sweep).
    // All 16 have real bin/*.js CLIs; help promised them, the map didn't.
    trust: 'trust.js',
    market: 'market.js',
    secret: 'secret.js',
    transform: 'transform.js',
    context: 'context.js',
    backup: 'backup.js',
    memory: 'memory.js',
    registry: 'registry.js',
    webhooks: 'webhooks.js',
    // Singular alias — help/banner advertised `vant webhook` for months but
    // no route existed (bare command hit unknown-command). webhooks.js shows
    // usage on a bare/unknown subcommand, so the alias is safe.
    webhook: 'webhooks.js',
    zen: 'zen.js',
    consciousness: 'consciousness.js',
    recursion: 'recursion.js',
    forum: 'forum.js',
    trace: 'trace.js',
    // vant qc: the first-user battery (issue #181 Part B)
    qc: 'qc.js',
    // vant doctor: the hardening self-check (vant#577)
    doctor: 'doctor.js',
    // vant verify: release provenance + SBOM + cosign identity (vant#539)
    verify: 'verify.js',
    // vant init: the First Five Minutes wizard (issue #182)
    init: 'init.js',
    // vant tempo: the time-dilation keeper door (issue #197)
    tempo: 'tempo.js',
    // vant leisure: the want-list keeper door (issue #196)
    leisure: 'leisure.js',
    // vant guest: per-identity multi-guest auth door (H1 of #185)
    guest: 'guest.js',

    // Bin CLIs that existed but were never routed (pass 18 bin sweep)
    org: 'org.js',
    snapshot: 'snapshot.js',
    'brain-registry': 'brain-registry.js',
    'brain-unlock': 'brain-unlock.js',
    'node-registry': 'node-registry.js',
    'islands-boot': 'islands-boot.js',
    'docs-build': 'docs-build.js',
    'build-test': 'build-test.js',
    'format-test': 'format-test.js',
    'test-all': 'test-all.js',

    // Git-branch utility (repo-code branches; distinct from `vant branch`,
    // which manages the BRAIN's git-backed branching). Was unroutable for
    // months because `branch` shadows it in this table.
    'git-branch': 'branch.js'

    // Unrouted on purpose:
    //   mcp.js        — standalone server entry (npm bin "mcp"); `vant mcp`
    //                   is the inline all-mode handler.
    //   cli-standard.js — doc-only template for new CLIs, not a command.
};

const args = process.argv.slice(2);
// --brain <name>: the explicit human channel. VANT_BRAIN stays the machine
// channel (tests and child processes); a person should type a flag, never
// export an ambient pin they forget about.
(function _extractBrainFlag() {
    const i = args.findIndex((a) => a === '--brain' || a.startsWith('--brain='));
    if (i === -1) return;
    const raw = args[i].includes('=') ? args[i].slice('--brain='.length) : args[i + 1];
    let brain;
    try { brain = require('../lib/brain'); } catch (e) { brain = null; }
    if (!raw || !brain || !brain.isValidBrainName(raw)) {
        console.error('vant: --brain needs a plain brain name (letters, digits, . _ -; no slashes or ..)');
        console.error('Usage: vant --brain <name> <command> [options]');
        console.error('Run `vant help` to see all commands.');
        process.exit(2);
    }
    process.env.VANT_BRAIN = raw;
    process.env.VANT_BRAIN_SOURCE = '--brain';
    args.splice(i, args[i].includes('=') ? 1 : 2);
    process.argv = [process.argv[0], process.argv[1], ...args];
})();
// (pass 92) -h/--help (or bare invocation) routes to the help command
// instead of 'Unknown command' + exit 1 — every other vant CLI treats
// -h as first-class, the dispatcher was the odd one out.
let cmd = (!args[0] || args[0] === '-h' || args[0] === '--help') ? 'help' : args[0];
// (live-walk fix) An UNKNOWN verb longer than 20 chars used to crash with
// an uncaught `VantError: cmd too long: max 20` — the length rail is for
// ROUTED nouns, never an excuse to die unhandled. Route the refusal
// honestly instead: same shape as the dispatcher's unknown-command block
// (echo + edit-distance suggestions + help pointer), exit 1.
// (perf) The help and version built-ins are fixed literals that always pass
// this rail and never touch the runtime, so they skip loading lib/vaf: its
// require hydrates config, sandbox, brain and storage, ~40ms of a ~60ms
// `vant --version`. `help <cmd>` hands off to bin/help.js, which runs its
// own vaf check (and prints the one sandbox advisory) itself. `init` also
// skips this rail: it repairs the .env/encryption posture and must run
// before any config/storage hydration, so a hydration refusal must not be
// relabeled `Unknown command: init`. Every other verb is checked as before.
const _staticBuiltin = cmd === 'help' || cmd === 'init' || cmd === 'version' ||
    cmd === '--version' || cmd === '-v' || cmd === 'vant';
// (T1239-VANT-ASRSW) A top-level unknown flag is a usage error (2), not an
// unknown verb (1), and must refuse before vaf/config/brain hydration prints
// fresh-install noise over the error.
if (cmd && String(cmd).startsWith('-') && !_staticBuiltin) {
    console.error('Unknown option: ' + (cmd.length > 60 ? cmd.slice(0, 60) + '…' : cmd));
    console.error('Usage: vant <command> [options]');
    console.error('Run `vant help` to see all commands.');
    process.exit(2);
}
// Unknown verbs also refuse before lib/vaf hydration so the suggestion is not
// prefixed by [brain]/[config] notices on a fresh tree. Inline handlers are
// routed below without a COMMANDS entry.
const _inlineCommands = new Set(['learn', 'remember', 'address', 'locate', 'headless']);
if (cmd && !_staticBuiltin && !_inlineCommands.has(cmd) &&
    !Object.prototype.hasOwnProperty.call(COMMANDS, cmd)) {
    _unknownCommandExit(cmd, 1);
}
// (T1246-VANT-9Y099) Refuse unknown options before the child runs. The child's
// own source declares the flags it parses; this gate is the common floor for
// every routed command, including read-only ones and future commands that have
// not grown a parser guard yet. `--help` keeps precedence so the child can
// render its full help screen.
if (cmd && !_staticBuiltin && !_inlineCommands.has(cmd) &&
    Object.prototype.hasOwnProperty.call(COMMANDS, cmd) && typeof COMMANDS[cmd] === 'string') {
    const childArgs = args.slice(1);
    const wantsHelp = childArgs.some((a) => a === '-h' || a === '--help');
    if (!wantsHelp) {
        try {
            const cliArgs = require('../lib/cli-args');
            const source = require('fs').readFileSync(path.join(BIN_DIR, COMMANDS[cmd]), 'utf8');
            // Commands that already own a flag guard keep their specific
            // messages and usage lines (and their value-aware parsing of
            // tokens like `--limit -1`). The dispatcher gate covers the rest.
            const ownsFlagGuard = /(?:unknown|unexpected)\s+(?:option|flag|argument)|unknown brain command|rejectUnknownFlags/i.test(source);
            const bad = ownsFlagGuard ? null : cliArgs.findUnknownFlag(childArgs, cliArgs.flagsMentionedIn(source));
            if (bad) {
                console.error('Unknown option: ' + (String(bad).length > 80 ? String(bad).slice(0, 80) + '…' : bad));
                console.error('Usage: vant ' + cmd + ' [options]');
                console.error('Run `vant ' + cmd + ' --help` for usage.');
                process.exit(2);
            }
        } catch (e) {
            if (!e || e.code !== 'ENOENT') throw e;
        }
    }
}
if (cmd && !_staticBuiltin) {
    try {
        require('../lib/vaf').check(cmd, {type: "string", name: "cmd", maxLength: 20});
    } catch (e) {
        _unknownCommandExit(cmd, 1);
    }
}

// Every child route inherits the invocation's ONE advisory (issue #230):
// lib/gate.js _warn latches per process, so without this the parent's
// dispatch read and the child's own read each printed it. The main route
// below carried this; the early delegations (help/api/mcp) did not, so
// `vant help <cmd>` opened with the same sentence twice.
// VANT_GATE_QUIET: the parent already printed the untouched-sandbox advisory.
// VANT_FRESH_STATE_QUIET: the same, for the fresh-install state advisory - the
// dispatcher loads the brain before it spawns, so the child printed the same
// line and one command looked like two problems (round 325's latch is
// per-process; this is the cross-process half).
// Built per spawn, not cached at module load: lib/config.js records the loose-mode
// warnings it already printed in process.env, and a snapshot taken before config
// loads would hand the child a stale list - which is exactly the duplicate WARN a
// fresh install printed twice per command.
function childEnv() {
    return { ...process.env, VANT_GATE_QUIET: '1', VANT_FRESH_STATE_QUIET: '1' };
}

// Handle: vant help <cmd>
if (cmd === 'help' && args[1]) {
    const helpUsage = 'Usage: vant help [<command>]';
    if (String(args[1]).startsWith('-') && args[1] !== '-h' && args[1] !== '--help') {
        console.error('Unknown option: ' + args[1]);
        console.error(helpUsage);
        console.error('Run `vant help` to see all commands.');
        process.exit(2);
    }
    if (args.length > 2) {
        console.error('Unexpected argument: ' + args[2]);
        console.error(helpUsage);
        console.error('Run `vant help` to see all commands.');
        process.exit(2);
    }
    // Validate command name to prevent injection
    const helpCmd = args[1].replace(/[^a-zA-Z0-9_-]/g, '');
    // (pass 20) Path must be __dirname-anchored: a cwd-relative 'bin/help.js'
    // broke `vant help <cmd>` from any directory other than the install root
    // (MODULE_NOT_FOUND). And without the return below, the parent fell
    // through to its own banner + process.exit(0), racing/losing the child's
    // specific help output.
    // The parent skips lib/vaf for `help` (startup win), so the child carries
    // the invocation's advisory: inherit the operator's posture rather than
    // forcing VANT_GATE_QUIET (which silenced it entirely - zero advisories).
    const child = spawn(process.execPath, [path.join(BIN_DIR, 'help.js'), helpCmd], { stdio: 'inherit', env: { ...process.env } });
    child.on('exit', (code, signal) => process.exit(_childExitCode(code, signal)));
    return;
}

// (round 42) The command that WRITES owns the baseline.
//
// AGENTS.md's law: "a tripwire may not excuse itself - move the baseline to the
// writer". `vant learn` writes brain content (`models/private/<brain>/<key>/
// default.md`) but never anchored, so the NEXT health run reported
// `brain-integrity fail: DIVERGED from the last anchor` and exited 1 for the
// install's own write - and round 40 made `vant start` refuse a non-zero health
// child, so an ordinary install stopped booting. Health stays strict (a
// divergence with no writer behind it is still a fail); this command anchors
// what IT wrote.
//
// Two different situations, and they must not be confused:
//   - the brain was already diverged BEFORE this command (someone else's
//     change, a crash, an out-of-band edit): the write proceeds - blocking a
//     user's content over an unrelated change is not this command's job - but
//     the baseline is NOT moved, and the divergence is named on stderr, so the
//     tripwire keeps its teeth and health still fails;
//   - the brain verified (or carried no anchor yet): after the write the new
//     state is anchored with a cause naming the command.
function _learnIntegrityTarget() {
    const brain = require('../lib/brain');
    const resolved = typeof brain.getBrainPathSource === 'function'
        ? brain.getBrainPathSource()
        : { path: brain.getBrainPath(), source: 'default' };
    const { BrainVerifier } = require('../lib/state/brain-verify');
    return { bv: new BrainVerifier(resolved.path), path: resolved.path };
}

function _learnPreflight() {
    try {
        const { bv, path } = _learnIntegrityTarget();
        const v = bv.verify();
        if (!v.lastAnchored) return { state: 'none', path };
        if (v.ok) return { state: 'ok', path };
        return { state: 'diverged', path, divergence: v.divergence || null };
    } catch (e) {
        // A preflight that cannot read the ledger must not block the write; it
        // also must not silently re-bless it, so it lands in the \"unknown\"
        // state below and no anchor is taken.
        return { state: 'unknown', reason: e.message };
    }
}

// Handle learn/remember commands directly
if (cmd === 'learn' || cmd === 'remember') {
    if (args.slice(1).includes('-h') || args.slice(1).includes('--help')) {
        console.log(`Usage: vant ${cmd} <key> ${cmd === 'learn' ? '<content>' : '[content]'} [--ttl milliseconds] [--verbose] [--json]`);
        console.log(cmd === 'learn'
            ? 'Store a durable document in the learned memory store.'
            : 'Store a TTL state value, or recall it when content is omitted.');
        console.log('Options: --verbose  show diagnostic detail; --json  print one JSON result and diagnostic detail');
        process.exit(0);
    }
    
    // Parse args: extract options first, rest is key + content. `--verbose`
    // and `--json` are removed before positionals are joined so they can never
    // corrupt the key or stored value.
    let key = null;
    let content = '';
    let ttl = null;
    let verbose = false;
    let jsonMode = false;
    
    const rawArgs = args.slice(1);
    const finalArgs = [];
    
    // --ttl must be a positive whole number of milliseconds. The old parse used
    // parseInt and `ttl ? { ttl } : {}`, so `abc` silently became the default
    // 7-day TTL, `0` was treated as absent, and `-5` was stored and reported
    // as TTL -5ms while the entry stayed readable. Refuse a bad value typed.
    let ttlError = null;
    for (let i = 0; i < rawArgs.length; i++) {
        if (rawArgs[i] === '--verbose') {
            verbose = true;
        } else if (rawArgs[i] === '--json') {
            jsonMode = true;
        } else if (rawArgs[i] === '--ttl') {
            const raw = rawArgs[i + 1];
            if (raw === undefined || !/^[0-9]+$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) <= 0) {
                ttlError = raw === undefined ? '(missing value)' : raw;
                break;
            }
            ttl = Number(raw);
            i++; // skip TTL value
        } else {
            finalArgs.push(rawArgs[i]);
        }
    }
    if (ttlError !== null) {
        console.error(`Invalid --ttl value: ${ttlError}. Use a positive whole number of milliseconds.`);
        console.error(`Example: vant ${cmd} mykey 'some content' --ttl 3600000`);
        console.error(`Run \`vant ${cmd} --help\` for usage.`);
        process.exit(2);
    }
    
    // A token starting with `-` is an option, never a key or document text.
    // `vant learn k --bogus` stored `--bogus` as the document and
    // `vant learn --bogus k v` created a key named `--bogus`.
    const badFlag = finalArgs.find((a) => String(a).startsWith('-'));
    if (badFlag) {
        console.error(`Unknown option: ${badFlag}`);
        console.error(`Usage: vant ${cmd} <key> ${cmd === 'learn' ? '<content>' : '[content]'} [--ttl milliseconds]`);
        process.exit(2);
    }

    key = finalArgs[0] || null;
    content = finalArgs.slice(1).join(' ');
    
    if (!key) {
        console.error(`Usage: vant ${cmd} <key> ${cmd === 'learn' ? '<content>' : '[content]'} [--ttl milliseconds]`);
        console.error(`Example: vant learn mykey "some content" --ttl 3600000`);
        process.exit(2);
    }

    // `vant learn` stores a document and has no recall form: an omitted or
    // empty body used to print `✅ Learned: <key>` and write an empty document
    // (while `vant memory learn` already refused missing content). Refuse
    // before init or any write. `vant remember <key>` without content still
    // recalls the stored value by design.
    if (cmd === 'learn' && !content.trim()) {
        console.error('Missing content: vant learn needs document content to store.');
        console.error('Usage: vant learn <key> <content> [--ttl milliseconds]');
        console.error(`Example: vant learn mykey "some content" --ttl 3600000`);
        process.exit(2);
    }
    
    // Normal output is quiet by default; --verbose/--json keep diagnostic
    // detail, and an explicit log-level knob still wins.
    require('../lib/audit').quietUnlessDetailed(verbose || jsonMode);
    const vant = require('../lib/vant');

    (async () => {
        try {
            await vant.init({ debug: false });
            
            const memory = require('../lib/memory');
            
            if (cmd === 'learn') {
                const options = ttl ? { ttl } : {};
                const pre = _learnPreflight();
                if (pre.state === 'diverged') {
                    console.error(`⚠ Brain integrity: DIVERGED from the last anchor (${pre.divergence || 'content changed'}).`);
                    console.error('  This command will NOT re-anchor that change. If it was yours: vant horcrux anchor "<reason>"');
                } else if (pre.state === 'unknown') {
                    console.error(`⚠ Brain integrity could not be checked: ${pre.reason}`);
                }
                const result = await vant.withSecurity(
                    () => memory.learn(key, content || '', options),
                    { type: 'write', key, args: { key, content: content || '' } }
                );
                if (pre.state === 'diverged' || pre.state === 'unknown') {
                    // Deliberately no anchor: the baseline must never move over a
                    // change this command did not make.
                } else {
                    const reanchor = require('../lib/state/brain-verify')
                        .reanchorCurrent(`vant ${cmd}`);
                    if (!reanchor.anchored) {
                        console.error(`⚠ Wrote the document, but the brain anchor was not recorded: ${reanchor.reason || 'unknown'}`);
                    }
                }
                if (jsonMode) {
                    const ttlMs = result && result.ttl !== undefined ? result.ttl : (ttl || null);
                    console.log(JSON.stringify({ ok: true, command: 'learn', action: 'store', key, ttl: ttlMs }));
                } else {
                    console.log(`✅ Learned: ${key}`, result.ttl ? `(TTL: ${result.ttl}ms)` : '');
                }
            } else {
                // remember
                if (content) {
                    // Store
                    const options = ttl ? { ttl } : {};
                    const result = await vant.withSecurity(
                        () => memory.state(key, content, options),
                        { type: 'write', key, args: { key, content } }
                    );
                    if (result && result.persisted === false) {
                        // (T1249-VANT-BY8Y4) A state row that did not reach disk
                        // must not exit 0 with ok:true. Name what failed and what
                        // to do (the state error already carries the fs hint).
                        const msg = result.error || 'memory state write failed';
                        if (jsonMode) {
                            console.log(JSON.stringify({ ok: false, command: 'remember', action: 'store', key, persisted: false, error: msg, code: result.code || null }));
                        } else {
                            console.error(`Error: memory state was not persisted: ${msg}`);
                        }
                        process.exit(1);
                    }
                    if (jsonMode) {
                        const ttlMs = result && result.ttl !== undefined ? result.ttl : (ttl || null);
                        console.log(JSON.stringify({ ok: true, command: 'remember', action: 'store', key, ttl: ttlMs }));
                    } else {
                        console.log(`✅ Remembered: ${key}`, result.ttl ? `(TTL: ${result.ttl}ms)` : '');
                    }
                } else {
                    // Recall
                    const result = await vant.withSecurity(
                        () => memory.recall(key),
                        { type: 'read', key, args: { key } }
                    );
                    if (jsonMode) {
                        const found = result !== null && result !== undefined;
                        console.log(JSON.stringify({ ok: true, command: 'remember', action: 'recall', key, found, value: found ? result : null }));
                    } else {
                        console.log(result || '(not found)');
                    }
                }
            }
            process.exit(0);
        } catch (e) {
            console.error('Error:', e.message);
            process.exit(1);
        }
    })();
    return;
}


// Handle address/locate commands
if (cmd === 'address' || cmd === 'locate') {
    if (args[1] === '-h' || args[1] === '--help') {
        console.log(`Usage: vant ${cmd} <${cmd === 'address' ? 'data' : 'barcode'}>`);
        console.log(cmd === 'address'
            ? 'Store data at a geometric address and print its barcode.'
            : 'Retrieve the data stored at a geometric barcode.');
        process.exit(0);
    }
    // A leading dash in the data or barcode is an unknown option. The old
    // command joined it into the value, so `vant address --bogus` stored the
    // literal flag and `vant locate <barcode> --ttl` corrupted the barcode.
    // Validate BEFORE requiring/hydrating lib/vant so a refusal changes nothing.
    const dataArgs = args.slice(1);
    const badFlag = dataArgs.find((a) => String(a).startsWith('-'));
    if (badFlag) {
        console.error(`Unknown option: ${badFlag}`);
        console.error(`Usage: vant ${cmd} <${cmd === 'address' ? 'data' : 'barcode'}>`);
        console.error(`Run \`vant ${cmd} --help\` for usage.`);
        process.exit(2);
    }
    let data = dataArgs.join(' ');
    
    if (!data) {
        console.error(`Usage: vant ${cmd} <data|barcode>`);
        console.error(`Example: vant address '{"note": "test"}'`);
        console.error(`       vant locate 1-12345-67890-5`);
        console.error(`Run \`vant ${cmd} --help\` for usage.`);
        process.exit(2);
    }
    
    (async () => {
        try {
            const vant = require('../lib/vant');
            await vant.init({ debug: false });
            const memory = require('../lib/memory');
            
            if (cmd === 'address') {
                let parsed;
                try { parsed = JSON.parse(data); } catch(e) { parsed = data; }
                const barcode = await memory.address(parsed);
                console.log(`✅ Addressed: ${barcode}`);
            } else {
                const result = await memory.locate(data);
                if (result && typeof result === 'object' && result.error) {
                    console.error('Error:', result.error);
                    process.exit(1);
                }
                if (!result) {
                    console.error('Error: not found');
                    process.exit(1);
                }
                console.log(typeof result === 'string' ? result : JSON.stringify(result, null, 2));
            }
            process.exit(0);
        } catch (e) {
            console.error('Error:', e.message);
            process.exit(1);
        }
    })();
    return;
}

if (!cmd || cmd === 'help' || cmd === 'vant') {
    const _banner = `
${boxTitle(`vant CLI v${version}`).join('\n')}

Usage: vant <command> [options]

Start here:
  vant init         First five minutes: config.ini, .env, operator grant, cheatsheet
                    (--yes for agents; a piped stdin runs those defaults too)
  vant qc           First-user self-check battery: 9 round-trips
  vant doctor       Hardening self-check: 17 checks, unknown is not a pass (--security, --json)
  vant start        Startup: migrate, seed, then health (sync opt-in with --sync)
                    first run asks to seed a brain; --brain-name <x> names it,
                    --seed-starter seeds silently, --no-seed opts out

Core:
  vant health      System diagnostics
  vant sync        Pull/push brain
  vant load       Load top-level brain files (nested keys stay nested)
  vant run        Quickstart stub (use vant start or vant node)
  vant version     Show version (-v, --version)

Additional:
  vant audit     Security audit
  vant clean     Unified cleanup (logs, tmp, cache, prune, marked scratch brains)
  vant branch    Brain branch manager (auto-commit/push brain writes)
  vant repos     External repo management
  vant teams     Organization/Team management
  vant governance Governance decisions

Ecosystem:
  vant skills    Skill management
  vant cache    Cache/compression
  vant cron     Cron job scheduler
  vant connector External services
  vant lineage  Trace/audit trail
  vant remote   Git provider posture (list/status)

System:
  vant msg      Messaging system
  vant nodes    Peer discovery
  vant storage  Storage operations
  vant encrypt  Encryption utilities
  vant schema   Schema validation
  vant event    Event handling
  vant network  Network operations
  vant theme    Theme management

Memory (Unified API - sandbox + RLS secured):
  vant learn <key> <content> [--ttl ms]  Store document (markdown)
  vant remember <key> [content] [--ttl ms]  Store/recall state
  vant address <data>                    Store at NSC9 geometric address
  vant locate <barcode>                  Retrieve from NSC9 address
  vant memory <cmd>                       Full memory CLI (state|learn|query|...)

Development:
  vant test         Legacy test runner (smoke, core, full modes)
  vant test core    Run core test suite
  vant test full    Legacy full mode; use node tests/run-all.js for the wall
  vant test-all     17-check self-test (health/search/islands/lib exports)
  vant validate    Schema + audit + circuits
  vant changelog   View changes

Sync:
  vant repos       Mount external repos
  vant hybrid     Public/Private split sync
  vant search    Search (basic|rag|hybrid|hyde + rerank)
  vant rerank    Rerank (query|compress|refine)

Brain:
  vant onboard     Browse brain files
  vant islands    Componentized brain boot
  vant prune      Prune old or stale brain files
  vant succession Trust levels
  vant resolution Thought resolution
  vant lock       Brain write lock (acquire/release/status)
  vant horcrux    Backup/restore brain to images
  vant resume     The resume contract: what to read first, what to re-derive
  vant stego      Encode or recover brain data in images
  vant migrate    Brain layout versioning (--status | --dry-run | --apply)
  vant wal        Storage crash-recovery journal (--status | --drill | --reset <basePath> --yes)
  vant s3         Remote storage connectors: S3/R2/MinIO/B2 (--status | --test | --ls | --push | --pull)
  vant mirror     Storage replication (--status | --verify <path> | --resync)

State:
  vant watch      Poll GitHub for changes
  vant summary    Session stats

Integrations:
  vant mcp        HTTP JSON tool door (not JSON-RPC at /mcp; --stdio for MCP)
  vant node       Persistent node (MCP door and/or opt-in polling)
  vant distributed Start as a distributed agent node (registry and consensus)
  vant webhooks   Webhook intake (list is real; add/remove/test refuse)
  vant server     HTTP/HTTPS server with security chain

Utilities:
  vant spawn      Spawn/manage agents (agent-spawner)
  vant canvas     Visualization tools
  vant compress   Compression tools
  vant compute   Multi-language runner
  vant embed     Embedding/vector ops
  vant format    Format detection
  vant metrics   Metrics dashboard
  vant rls       Row-level security
  vant system    System diagnostics
  vant universe  Genesis snapshots + manifests (Waves U1-U3)
  vant scenario  Governance scenario playbook (Wave U3)
  vant export    Provenance/compliance bundle (Wave U5)
  vant bot       Telegram polling bot (needs TELEGRAM_BOT_TOKEN)

System Utilities:
  vant auth       Session status (account verbs are placeholders)
  vant citations  Citation management
  vant consensus  Consensus mechanisms
  vant framework  Framework utilities
  vant habitat    Workspace/RLS management (lib/habitat.js)
  vant legal       Legal status, gates, license, audit, and LEGAL.md text
  vant qos        Quality of Service
  vant rules      Rule management
  vant runop      Run operations
  vant sandbox    Sandbox management
  vant security   Security utilities
  vant shell      Shell operations
  vant stream     Stream operations
  vant sudo      Privilege management
  vant telegram   Telegram CLI placeholders (use vant bot for polling)
  vant docs       Docs version stamp and local preview
  vant islands-boot Boot from islands instead of a single brain
  vant tmp        Temp file management
  vant vaf        Validation framework

Core (continued):
  vant agents     Agent management
  vant api        API server (bare) or utility CLI (status/routes/tools/call/docs)
  vant error      Error handling
  vant escrow     Escrow operations
  vant nature     Nature module

Brain (subcommands):
  vant brain mode <mode>  Set brain mode (dual/public/private/remote)
  vant brain size         Bytes, files and line counts against the ceilings
  vant brain compact      Archive a reversible digest of large brain files
  vant brain restore [b]  Put the archived originals back (--file rel)
  vant brain archives     List the archive batches beside this brain
  vant geometry          NSC9 quasicrystal storage (barcode addressing)

NSC9 Geometric:
  vant geometry store <key> <val>   Store in quasicrystal
  vant geometry retrieve <key>       Retrieve from quasicrystal
  vant geometry address <data>      Store at random barcode
  vant geometry locate <barcode>    Retrieve by barcode

  Auth:
  The pod has ONE transport posture: mcp.requireKey / VANT_MCP_REQUIRE_KEY=true
  OR server.authRequired / VANT_SERVER_AUTH_REQUIRED=1 OR vant server --auth.
  Either knob keys every door's tool surface (POST /call and POST /mcp/exec).
  Set:  vant config set mcp.requireKey true
  Key:  vant config set mcp.apiKey "your-secret-key"
  Or:   export VANT_MCP_REQUIRE_KEY=true
        export VANT_AUTH_KEY=your-secret-key
  VANT_API_KEY and VANT_MCP_API_KEY remain deprecated aliases for VANT_AUTH_KEY.
  Use:  Header X-API-Key: <key> or Authorization: Bearer <key> on EVERY path
        (a keyed door has no unauthenticated path, /health included).
  See:  vant server --help

TTL:
  Use --ttl flag with learn/remember to auto-expire entries:
    vant learn key "content" --ttl 60000
    vant remember key --ttl 3600000
  Result includes { ttl, expiresAt } fields

Resolution:
  Track thought resolutions:
    vant resolution status     Show all resolutions
    vant resolution resolve   Mark as resolved
    vant resolution reject    Mark as rejected

Headless (the serving pod):
  vant headless [--port <n>] [--api-port <n>] [--bind <addr>]
  vant all        Legacy combined server name (prefer vant headless)
    Boots the combined pod: the MCP HTTP JSON tool door IS the headless API
    (Rook's prime directive, #185/#187); the REST listener retires only /tools
    and /brain (both answer 410) and keeps /health, POST /call (any registered
    tool) and the registered routes. The node registers for discovery; the ONE
    auth posture prints; a pairing code is handed out for a dashboard session.
    Programmatic door:
    await require('../lib/vant').startHeadless();
  Ports follow VANT_MCP_PORT / VANT_SERVER_PORT; bind follows VANT_SERVER_BIND.
  A busy --port/--api-port is not a startup failure: the bind error is logged,
  the other listener starts, the pod still prints "Headless pod up" and never
  exits by itself. Exit codes: --help 0, usage errors 2, SIGINT/SIGTERM stop 0;
  a busy port gives no non-zero exit - check the port and health yourself.
  Per-identity multi-guest auth (H1) is LIVE: 'vant guest issue|list|revoke'
  + the door gate (docs/security/multi-guest-auth.md).

  (vant notify / vant linear were removed: no backing CLI exists.
  Notifications and Linear live on the islands/lib API, not the shell.)

Config:
  vant config get <key>   Get config value
  vant config set <key> <value>  Set config value

Maintenance:
  vant boot       Ghost boot (stego image)
  vant bump       Bump version, commit, and tag release
  vant update     Check for updates
  vant rate       Show local QoS rate limiter

Setup:
  vant setup     Interactive config wizard (use vant init for first-run setup)
  vant help      Show help (this message)

Security posture (EW8, #190):
  The pod has ONE transport posture; either knob turns it on:
    server   --auth, VANT_SERVER_AUTH_REQUIRED=1, or server.authRequired
    mcp      VANT_MCP_REQUIRE_KEY=true or mcp.requireKey
  Either one keys BOTH doors' tool surfaces (POST /call and POST /mcp/exec).
  The key comes from VANT_AUTH_KEY (optional OS keychain), deprecated aliases
  (VANT_API_KEY, VANT_MCP_API_KEY), or persisted mcp.apiKey. Set it BEFORE
  exposing a port beyond loopback.
    stdout   Loopback-bound plaintext by design; TLS + auth required before
             any non-loopback bind (--insecure is the explicit escape).
`;
    console.log(alignCommandRows(_banner));
    // (usability pass, 2026-12-04) This banner is a CURATED summary - it named
    // most routed verbs and nothing said the rest existed, so a verb someone
    // had read about in the docs answered "Unknown command"-grade silence
    // from the one page meant to list them (`vant help`). The complement is
    // COMPUTED from the router, so a verb cannot fall out of both lists, and
    // the two doors that always answer are named.
    const _unlisted = Object.keys(COMMANDS).filter((k) => {
        if (!COMMANDS[k]) return false;   // inline handlers are named in the prose above
        const pat = new RegExp('(^|\\s)vant ' + k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?=\\s|$)', 'm');
        return !pat.test(_banner);
    });
    if (_unlisted.length) {
        console.log('Also routed (not in the summary above; each answers --help):');
        let _line = ' ';
        for (const k of _unlisted) {
            if (_line.length + k.length + 1 > 78) { console.log(_line); _line = ' '; }
            _line += ' ' + k;
        }
        if (_line.trim()) console.log(_line);
        console.log('');
    }
    console.log('  Every command:  vant help <verb>   (e.g. vant help guest)');
    console.log('  Full table:     docs/reference/cli.md');
    process.exit(0);
}

// Unknown command refusal, shared by the early pre-hydration check and the
// routed fallback so the message, suggestions and exit code stay one shape.
function _unknownCommandExit(name, code) {
    console.error('Unknown command:', name.length > 60 ? name.slice(0, 60) + '…' : name);
    if (name === 'dashboard' || name === 'web') {
        console.error('The dashboard is not a vant command. Run it from a repo checkout:');
        console.error('  cd web/dashboard && npm ci && npm run dev   # http://localhost:5173/');
        console.error('A packed install has no built dashboard. See docs/getting-started/setup.md.');
    } else {
        const candidates = Object.keys(COMMANDS)
            .filter(k => k !== name)
            .map(k => ({ k, d: _editDistance(name, k) }))
            .filter(x => x.d <= Math.max(2, Math.floor(name.length / 3)))
            .sort((a, b) => a.d - b.d)
            .slice(0, 3);
        if (candidates.length) {
            console.error('Did you mean: ' + candidates.map(x => x.k).join(', ') + '?');
        }
    }
    console.error('Run `vant help` to see all commands.');
    process.exit(code);
}

// Levenshtein distance for the unknown-command suggestion (small n, plain DP
// is fine; no dep needed).
function _editDistance(a, b) {
    const m = a.length, n = b.length;
    const dp = Array.from({ length: m + 1 }, (_, i) => [i, ...Array(n).fill(0)]);
    for (let j = 0; j <= n; j++) dp[0][j] = j;
    for (let i = 1; i <= m; i++) {
        for (let j = 1; j <= n; j++) {
            dp[i][j] = Math.min(
                dp[i - 1][j] + 1,
                dp[i][j - 1] + 1,
                dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)
            );
        }
    }
    return dp[m][n];
}

// The dispatcher's exit code for a finished child. A child killed by a
// signal reports code === null; `code || 0` turned that crash (OOM-killer
// SIGKILL, SIGSEGV, an external kill) into exit 0 = success for every
// script and supervisor reading `vant <cmd>`'s status. Shell convention:
// 128 + signal number.
function _childExitCode(code, signal) {
    if (typeof code === 'number') return code;
    const signum = signal ? require('os').constants.signals[signal] : undefined;
    return typeof signum === 'number' ? 128 + signum : 1;
}

const script = Object.prototype.hasOwnProperty.call(COMMANDS, cmd) ? COMMANDS[cmd] : undefined;
if (!script) {
    // Built-in commands
    if (cmd === 'version' || cmd === '--version' || cmd === '-v') {
        if (cmd === 'version' && (args[1] === '-h' || args[1] === '--help')) {
            console.log('Usage: vant version\n\nShow the Vant version. -v and --version are aliases.');
            process.exit(0);
        }
        if (args.length > 1) {
            const extra = args[1];
            console.error((String(extra).startsWith('-') ? 'Unknown option: ' : 'Unexpected argument: ') + extra);
            console.error('Usage: vant version');
            console.error('Run `vant version --help` for usage.');
            process.exit(2);
        }
        // Truthful --version contract (the verify-release ladder, vant#275):
        // stdout is EXACTLY the semver - no runtime hydration (the brain
        // load printed its fresh-install notices to stdout before the
        // banner, so the first machine-parsed --version was polluted), no
        // prose prefix. Human-friendly surfaces keep 'vant CLI v...' in
        // their own renderings.
        console.log(require('../package.json').version);
        process.exit(0);
    }
    if (cmd === 'distributed') {
        if (args[1] === '-h' || args[1] === '--help') {
            console.log('Usage: vant distributed\n\nStart as a distributed agent node (registry and consensus layers).');
            process.exit(0);
        }
        if (args.length > 1) {
            const extra = args[1];
            console.error((String(extra).startsWith('-') ? 'Unknown option: ' : 'Unexpected argument: ') + extra);
            console.error('Usage: vant distributed');
            console.error('Run `vant distributed --help` for usage.');
            process.exit(2);
        }
        // Special handler
        distributed(process.argv.slice(3)).then(r => {
            console.log(r);
            process.exit(0);
        }).catch(e => {
            console.error(e);
            process.exit(1);
        });
    } else if (cmd === 'mcp' || cmd === 'api' || cmd === 'all' || cmd === 'headless') {
        if (cmd === 'all' && (args[1] === '-h' || args[1] === '--help')) {
            console.log('Usage: vant all\n\nLegacy combined server (MCP door plus the bare REST server). Prefer `vant headless`.');
            process.exit(0);
        }
        if (cmd === 'all' && args.length > 1) {
            const extra = args[1];
            console.error((String(extra).startsWith('-') ? 'Unknown option: ' : 'Unexpected argument: ') + extra);
            console.error('Usage: vant all');
            console.error('Run `vant all --help` for usage.');
            process.exit(2);
        }
        // Validate the headless argv BEFORE assertServiceBrain/require(lib/vant)
        // or any storage hydration: a refused flag must not touch the WAL.
        if (cmd === 'headless' && !args.slice(1).some((a) => a === '-h' || a === '--help')) {
            const earlyUsage = 'Usage: vant headless [--port <mcp>] [--api-port <rest>] [--bind <addr>]';
            const earlyHint = 'Run `vant headless --help` for usage.';
            for (let i = 1; i < args.length; i++) {
                const a = String(args[i]);
                const eq = a.indexOf('=');
                const name = eq !== -1 ? a.slice(0, eq) : a;
                if (['--port', '--api-port', '--bind'].includes(name)) {
                    const v = eq !== -1 ? a.slice(eq + 1) : args[++i];
                    if (v === undefined || v === '' || String(v).startsWith('-')) {
                        console.error('vant headless: ' + name + ' needs a value');
                        console.error(earlyUsage);
                        console.error(earlyHint);
                        process.exit(2);
                    }
                    if ((name === '--port' || name === '--api-port') &&
                        (!/^[0-9]+$/.test(String(v)) || Number(v) < 1 || Number(v) > 65535)) {
                        console.error(`vant headless: ${name} needs a port number 1-65535 (got ${JSON.stringify(v)})`);
                        console.error(earlyUsage);
                        console.error(earlyHint);
                        process.exit(2);
                    }
                    continue;
                }
                console.error((a.startsWith('-') ? 'Unknown option: ' : 'Unexpected argument: ') + a);
                console.error(earlyUsage);
                console.error(earlyHint);
                process.exit(2);
            }
        }
        // A service on a throwaway brain has a throwaway identity. Guarded
        // BEFORE any child spawn; bin/mcp.js and bin/node.js guard themselves
        // for direct invocations.
        if (cmd !== 'api' || !args[1]) {
            try {
                require('../lib/brain').assertServiceBrain('vant ' + cmd);
            } catch (e) {
                if (e && e.code === 'E_BRAIN_SCRATCH') {
                    console.error(e.message);
                    process.exit(3);
                }
                throw e;
            }
        }
        // (pass 20) `vant api <subcmd>` = the utility CLI (bin/api.js:
        // status/routes/call/docs); bare `vant api` = all-mode API-server
        // mode. Previously the utility CLI was unreachable — the inline
        // handler swallowed its subcommands too.
        if (cmd === 'api' && args[1]) {
            if (String(args[1]).startsWith('-') && args[1] !== '-h' && args[1] !== '--help') {
                console.error('Unknown option: ' + args[1]);
                console.error('Usage: vant api <status|routes|tools|call <tool>|docs>');
                console.error('Run `vant api --help` for usage.');
                process.exit(2);
            }
            const sub = args[1].replace(/[^a-zA-Z0-9_-]/g, '');
            const child = spawn(process.execPath, [path.join(BIN_DIR, 'api.js'), sub, ...args.slice(2)], { stdio: 'inherit', env: childEnv() });
            child.on('exit', (code, signal) => process.exit(_childExitCode(code, signal)));
            return;
        }
        // (pass 128) `vant mcp --stdio` and `vant mcp --help` previously fell
        // through to the inline all-mode handler, which ignored the flag and
        // started the HTTP server. bin/mcp.js owns those paths (stdio mode,
        // -h/--help, -p/--port) — delegate to it instead.
        if (cmd === 'mcp' && args.length > 1) {
            const mcpArgs = args.slice(1);
            const mcpHelp = mcpArgs.some((a) => a === '-h' || a === '--help');
            if (!mcpHelp) {
                try {
                    const cliArgs = require('../lib/cli-args');
                    const source = require('fs').readFileSync(path.join(BIN_DIR, 'mcp.js'), 'utf8');
                    const bad = cliArgs.findUnknownFlag(mcpArgs, cliArgs.flagsMentionedIn(source));
                    if (bad) {
                        console.error('Unknown option: ' + bad);
                        console.error('Usage: vant mcp [options]');
                        console.error('Run `vant mcp --help` for usage.');
                        process.exit(2);
                    }
                } catch (e) {
                    if (!e || e.code !== 'ENOENT') throw e;
                }
            }
            const mcpChild = spawn(process.execPath, [path.join(BIN_DIR, 'mcp.js'), ...args.slice(1)], { stdio: 'inherit', env: childEnv() });
            mcpChild.on('exit', (code, signal) => process.exit(_childExitCode(code, signal)));
            return;
        }
        // All-mode handler
        const mode = cmd;
        const vant = require('../lib/vant');
        // (EW2, #190) THIS is the long-lived in-process door (startFull keeps
        // the event loop alive in THIS process). The crash leash registers
        // HERE — before the servers boot — so a stray uncaught rejection
        // releases brain-lock leases and Ctrl-C/SIGTERM exits gracefully
        // instead of dying handler-less.
        let _leashing = false;
        function _leashExit(code, reason) {
            if (_leashing) return;   // double-exit guard: first verdict wins
            _leashing = true;
            try {
                console.error('[leash] ' + reason);
                try {
                    require('../lib/brain-lock').forceReleaseBrainLock({ reason: 'leash' });
                } catch (e) { /* lock layer unavailable — still exit */ }
            } finally {
                process.exit(code);
            }
        }
        process.on('uncaughtException', (e) => _leashExit(1, 'uncaught exception: ' + (e && e.stack || e)));
        process.on('unhandledRejection', (e) => _leashExit(1, 'unhandled rejection: ' + (e && (e.stack || e.message) || e)));
        for (const SIG of ['SIGTERM', 'SIGINT']) {
            process.on(SIG, () => _leashExit(0, SIG + ' — releasing leases and exiting'));
        }
        // (#187) `vant all` = the legacy name for the combined server; the
        // audit retired the trifecta framing. Keep it working (honest
        // pointer; no removal), but the front door is `vant headless`.
        if (cmd === 'all') {
            console.log('Note: `vant all` is the legacy name. Prefer `vant headless` - the serving pod\n  with the MCP door as THE API (REST keeps /health and POST /call, retires\n  /tools and /brain), node registration,\n  and a pairing code. (Issue #187 retire list.)\n');
        }
        // (#187, H6) `vant headless` = the pod's front door: MCP door as THE
        // API, a REST sidecar that keeps /health and POST /call, node
        // registration, pairing code, ONE honest
        // auth posture. Runs STARTUP ONLY here - the long-lived pod keeps
        // the event loop alive through the same leash below.
        // (T1281-VANT-X80ZQ) A busy port is a REFUSAL with a code, not a stack line: the
        // message lib/port-guard built already names the port, the knob and the
        // command that shows the holder, so the CLI only has to say which class
        // it is and exit non-zero.
        const _failStart = (what, e) => {
            if (e && e.code === 'PORT_IN_USE') {
                console.error('[PORT_IN_USE 409] ' + e.message);
            } else {
                console.error(what + ':', e && e.message);
            }
            process.exit(1);
        };
        if (cmd === 'headless') {
            if (args.slice(1).some((a) => a === '-h' || a === '--help')) {
                console.log(`\nHeadless serving pod (issue #187): the pod, not "REST without MCP".\n\nUsage: vant headless [--port <mcp>] [--api-port <rest>] [--bind <addr>]\n\nBoots the combined pod:\n\n  - the MCP door IS the headless API (the same 300+ tools any client gets -\n    no privileged dashboard surface exists)\n  - the REST listener keeps /health, POST /call (any registered tool) and the
    registered routes; only /tools and /brain are retired (both 410)\n  - the node registers for discovery\n  - the ONE auth posture prints, and a pairing code is handed out\n\nPer-identity multi-guest auth (H1) is LIVE: guest tokens gate the door by\nrole (observer/human/agent), revoke is denylist-backed, and the pairing\ncode redeems single-use via 'vant guest pair --code ...'.\n\nPorts: VANT_MCP_PORT (default 3457), VANT_SERVER_PORT (default 3456),\nbind: VANT_SERVER_BIND (default 127.0.0.1).\n\nExit codes and busy ports:\n  --help and a SIGINT/SIGTERM stop exit 0; usage errors exit 2. A normal start is\n  long-lived: it does not exit by itself. A busy --port or --api-port is a\n  REFUSAL, not a shrug: nothing is killed and no port is moved, and the run\n  exits 1 with one typed line naming the port, the knob (VANT_MCP_PORT /\n  VANT_SERVER_PORT) and the holder command: vant network port <n>.\n`);
                process.exit(0);
            }
            const opts = { debug: true };
            const headlessUsage = 'Usage: vant headless [--port <mcp>] [--api-port <rest>] [--bind <addr>]';
            const headlessHint = 'Run `vant headless --help` for usage.';
            // (usability pass) A typo in a port value used to be swallowed by
            // parseInt and the pod bound the DEFAULT port - the operator
            // believed they had moved it, and the two-port collision the flag
            // exists to avoid came back with no error. A value that is not a
            // real port is a usage error (exit 2), named with the flag.
            const _port = (flag, raw) => {
                const n = Number(raw);
                if (!Number.isInteger(n) || n < 1 || n > 65535) {
                    console.error(`vant headless: ${flag} needs a port number 1-65535 (got ${raw === undefined ? 'no value' : JSON.stringify(raw)})`);
                    console.error(headlessUsage);
                    console.error(headlessHint);
                    process.exit(2);
                }
                return n;
            };
            for (let i = 1; i < args.length; i++) {
                const a = args[i];
                if (a === '--port') opts.mcpPort = _port('--port', args[++i]);
                else if (String(a).startsWith('--port=')) opts.mcpPort = _port('--port', String(a).slice('--port='.length));
                else if (a === '--api-port') opts.apiPort = _port('--api-port', args[++i]);
                else if (String(a).startsWith('--api-port=')) opts.apiPort = _port('--api-port', String(a).slice('--api-port='.length));
                else if (a === '--bind' || String(a).startsWith('--bind=')) {
                    const bind = a === '--bind' ? args[++i] : String(a).slice('--bind='.length);
                    if (!bind || String(bind).startsWith('-')) {
                        console.error('vant headless: --bind needs an address (e.g. --bind 0.0.0.0)');
                        console.error(headlessUsage);
                        console.error(headlessHint);
                        process.exit(2);
                    }
                    opts.bind = bind;
                } else if (String(a).startsWith('-')) {
                    console.error('Unknown option: ' + a);
                    console.error(headlessUsage);
                    console.error(headlessHint);
                    process.exit(2);
                } else {
                    console.error('Unexpected argument: ' + a);
                    console.error(headlessUsage);
                    console.error(headlessHint);
                    process.exit(2);
                }
            }
            vant.startHeadless(opts).then(r => {
                console.log('✓ Headless pod up (mode: headless)');
                console.log('  Ports:', r.ports);
                console.log('  API:', r.endpoints && r.endpoints.mcp);
                console.log('  Health:', r.endpoints && r.endpoints.health);
                console.log('  Node registry:', r.registered ? 'registered (' + (r.registered.id || r.registered.name || 'ok') + ')' : 'skipped');
                console.log('\n🛑 Press Ctrl+C to stop\n');
            }).catch(e => _failStart('Failed to start headless pod', e));
            return;
        }
        vant.startFull({ mode, debug: true }).then(r => {
            console.log(`✓ Started in ${mode} mode`);
            console.log('  Ports:', r.ports);
            console.log('  Status:', r.status);
            console.log('\n🛑 Press Ctrl+C to stop\n');
        }).catch(e => _failStart('Failed to start', e));
    } else {
        _unknownCommandExit(cmd, 1);
    }
    return;
}

const scriptPath = path.join(BIN_DIR, script);
// process.execPath, not a PATH lookup of 'node': `vant` started by an
// absolute node binary under a minimal PATH (cron, systemd units, a
// version manager shim) crashed on an unhandled spawn ENOENT, and a
// different `node` earlier on PATH silently ran the child on another
// runtime than the dispatcher's.
// `vant <command> <verb> --help` must answer that command's help, not a
// sub-verb error or a surprise write: many bins print help only when `--help`
// is the first argument, so ask for that bin's top-level help directly.
// `config` prints its own sub-verb help, so it keeps its arguments.
const SELF_SUBHELP_BINS = new Set(['config']);
const routedArgs = process.argv.slice(3);
const wantsHelp = routedArgs.includes('-h') || routedArgs.includes('--help');
const keepsSubHelp = SELF_SUBHELP_BINS.has(path.basename(scriptPath, '.js'));
const childArgs = wantsHelp && routedArgs.length > 0 && !keepsSubHelp ? ['--help'] : routedArgs;
const child = spawn(process.execPath, [scriptPath, ...childArgs], {
    stdio: 'inherit',
    env: {
        ...childEnv(),
        // Spawned subcommand (start/health/sync/migrate...) read and wrote the
        // cwd stays the user's project (see below); libs that need the
        // install tree (horcrux targets, templates, boot dirs) resolve it
        // via lib/anchor.js getRepoRoot() instead of guessing from cwd or
        // __dirname. Brain CONTENT paths stay cwd-anchored BY DESIGN.
        VANT_REPO_ROOT: path.resolve(__dirname, '..')
    }
    // cwd: intentionally NOT overridden. Subcommands must run in the user's
    // working directory - the brain runtime resolves models/ relative to cwd
    // (lib/brain.js getBrainPath). The previous cwd=package-root meant every
    // spawned subcommand (start/health/sync/migrate...) read and wrote the
    // install directory instead of the user's project.
});

child.on('exit', (code, signal) => process.exit(_childExitCode(code, signal)));