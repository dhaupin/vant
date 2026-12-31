/**
 * Vant Help Command
 * Shows all available commands with descriptions
 */

require("../lib/config"); // hydrate config so the sandbox advisory prints once (parent skips lib/vaf for help)
const theme = require("../lib/theme");
const path = require('path');
const fs = require('fs');

const COMMANDS = {
    // Core
    init: {
        desc: 'First five minutes - config.ini, .env, operator grant, cheatsheet',
        usage: 'vant init [--yes] [--encrypt-existing] [--reanchor-audit-head [--json]]',
        detail: 'Non-interactive by default when stdin is not a terminal (agents).\n--encrypt-existing seals a plaintext install; --reanchor-audit-head\nmigrates a legacy audit-head anchor. See: docs/getting-started/quick-start'
    },
    qc: {
        desc: 'First-user self-check battery - 9 round-trips',
        usage: 'vant qc',
        detail: 'memory, sync status, governance, forum, encrypt, horcrux, universe,\nescrow and config round-trips in fresh processes (the sync check is skipped\noutside a git checkout). A check that cannot run here is a skip with a reason,\nnever a silent pass.'
    },
    doctor: {
        desc: 'Hardening self-check - 17 checks, unknown is not a pass',
        usage: 'vant doctor [--security] [--json]',
        detail: '--security is optional: a bare `vant doctor` runs the same checks.\nExit 0 = ok or warn, 1 = fail, 2 = unknown (a check could not\nread its input), 3 = usage. See: https://github.com/dhaupin/vant/blob/axolotl/docs/operations/doctor-security.md'
    },
    start: {
        desc: 'Startup - migrate, seed, then health (sync opt-in with --sync)',
        usage: 'vant start [--sync] [--no-migrate] [--no-seed|--seed-starter] [--brain-name <name>]',
        detail: 'Runs layout migration, asks before seeding a starter brain, then health.\nSee: docs/getting-started/quick-start'
    },
    sync: {
        desc: 'Pull/push brain from/to GitHub',
        usage: 'vant sync [--pull|--push <msg>|--status] [--branch <name>]'
    },
    health: {
        desc: 'System diagnostics and model check',
        usage: 'vant health [--json] [--sweep] [--strict] [-q|--quiet]',
        detail: 'Exit 0 when every check is ok or warn; --strict treats warn as fatal.\nSee: vant health --help'
    },
    load: {
        desc: 'Load top-level brain files (md, json, yaml, yml, txt)',
        usage: 'vant load [name]',
        detail: 'Maps immediate files only: each file is one top-level key = basename\nwithout extension. .md/.txt values are strings; .json/.yaml/.yml values are\nparsed and kept whole (nested keys stay nested, not flattened). Subdirectories\nare ignored. Pass public or private to load models/<name>; no name loads the\nactive brain (or CONFIG MODEL_PATH).\nSee: vant load --help'
    },
    run: {
        desc: 'Quickstart stub - use vant start or vant node',
        usage: 'vant run'
    },
    
    // Info
    test: {
        desc: 'Legacy test runner (smoke, core, full modes)',
        usage: 'vant test [smoke|core|full]',
        detail: 'Smoke is the default mode. Use node tests/run-all.js for the full wall.\nSee: docs/reference/cli'
    },
    'test-all': {
        desc: '17-check CLI self-test (health/search/islands/lib exports)',
        usage: 'vant test-all',
        detail: 'Runs from any directory; exit 1 on any failure.\nSee: vant test-all --help'
    },
    tools: {
        desc: 'List or change the MCP tool tier (core, extended, admin)',
        usage: 'vant tools [list [--tier] [--json] | status | enable [--grant] <name> | disable <name>]',
        detail: 'A fresh install exposes the core tier only. A hidden tool answers\nexactly as an unknown one (no existence oracle). See: docs/reference/mcp-tools'
    },
    key: {
        desc: 'Split the brain key into recovery shares, or recover it',
        usage: 'vant key split --shares N --threshold M --out <dir> | vant key recover --share <file> ...',
        detail: 'Any threshold shares rebuild the key; fewer refuse and reveal nothing.\nA recovery writes a key:recover audit row. See: docs/security/encryption'
    },
    verify: {
        desc: 'Verify a release tarball against its provenance, SBOM and cosign identity',
        usage: 'vant verify <artifact> --provenance <file> --sbom <file> --bundle <file>',
        detail: 'Exit 1 on any digest or identity mismatch. See: docs/security/verify'
    },
    conform: {
        desc: 'Build or verify a dated ISO 9001 or ISO 27001 evidence bundle',
        usage: 'vant conform --profile iso9001|iso27001 [--since YYYY-MM-DD] [--out evidence.zip] | --verify evidence.zip',
        detail: 'Exit 1 when a clause has no record in the window, or the bundle fails its digest or HMAC. See: docs/conformance/evidence-bundle'
    },
    changelog: {
        desc: 'View recent changes',
        usage: 'vant changelog [--since <ref>] [--format markdown|short] [--limit <n>]',
        detail: 'Show git history as markdown or short entries (default 20 commits).\nSee: vant changelog --help'
    },
    summary: {
        desc: 'Session summary from the active brain',
        usage: 'vant summary [-j|--json]'
    },
    watch: {
        desc: 'Monitor GitHub for changes (poll)',
        usage: 'vant watch [--interval <seconds>] [--daemon]',
        detail: 'Poll every 60 seconds by default; --daemon writes .vant-watch.pid.\nSee: vant watch --help'
    },
    help: {
        desc: 'Show this help message',
        usage: 'vant help [command]'
    },
    
    // Maintenance
    setup: {
        desc: 'Interactive config wizard (config.ini; no secrets)',
        usage: 'vant setup',
        detail: 'Writes config.ini with the GitHub repo and optional transport.\nSecrets stay in environment variables. Needs a terminal; without one it\nrefuses with exit 2 and names `vant init --yes`. See: vant setup --help'
    },
    update: {
        desc: 'Check for new Vant releases',
        usage: 'vant update'
    },
    rate: {
        desc: 'Show or reset Vant\'s local QoS rate limiter',
        usage: 'vant rate [status|s|-s|--status] [reset <clientId>]',
        detail: 'Show the local limiter or reset one client (reset alias: r).\nSee: vant rate --help'
    },
    bump: {
        desc: 'Bump version, commit the change, and tag a release',
        usage: 'vant bump <major|minor|patch> [--yes]'
    },
    
    // Advanced
    lock: {
        desc: 'Brain write lock and install lock (multi-agent safety)',
        usage: 'vant lock acquire|release|status|force|install [--force|--release] [--agent <id>]',
        detail: `Brain lock for multi-agent writes.
  acquire - Acquire lease (prints and saves the token)
  release - Release lease (token-verified)
  status  - Active brain + whole-stack status
  force   - Force release (admin)
  install - Show the install lock (--force takes it; --release removes yours)
See: docs/reference/locks`
    },
    branch: {
        desc: 'Brain branch manager (auto-commit/push brain writes)',
        usage: 'vant branch status|auto|commit|push|pr|diff',
        detail: 'Git-backed brain branching.\nSee: vant branch --help'
    },
    
    // Integrations
    server: {
        desc: 'HTTP/HTTPS server with security chain',
        usage: 'vant server [--port <port>] [--host <host>] [--cert <path>] [--key <path>] [--insecure] [--auth]',
        detail: `Run Vant HTTP/HTTPS server.

Options:
  -p, --port <port>    Server port (default: 3456)
  -H, --host <host>    Bind address (default: 127.0.0.1)
  -c, --cert <path>    TLS certificate path
  -k, --key <path>     TLS key path
  -i, --insecure       Allow plaintext HTTP off loopback (explicit opt-in)
  -a, --auth           Require API key in the x-api-key header

Set VANT_AUTH_KEY for the API key, then require auth with --auth or
VANT_SERVER_AUTH_REQUIRED=1 (VANT_API_KEY is a deprecated alias).
Clients send the key in the x-api-key header.
See: vant server --help`,
    },
    mcp: {
        desc: 'Run the HTTP JSON tool door or MCP stdio transport',
        usage: 'vant mcp [--server] [--stdio] [-p|--port <port>]',
        detail: `Run the HTTP JSON tool door on port 3457 (default): GET /mcp/tools,
POST /mcp/exec ({tool,args} or {method,params}), GET /mcp/events, GET /health.
It is not MCP JSON-RPC over HTTP: GET /mcp and POST /mcp return 404. Use --stdio
for the MCP JSON-RPC 2.0 stdio transport (newline-delimited initialize/tools/list/
tools/call; legacy one-shot JSON/YAML still accepted).
Require auth with mcp.requireKey / VANT_MCP_REQUIRE_KEY (or server.authRequired /
VANT_SERVER_AUTH_REQUIRED - one posture keys both doors, POST /call included); set the key with
mcp.apiKey or VANT_AUTH_KEY (VANT_API_KEY and VANT_MCP_API_KEY are deprecated aliases).
See: docs/runtime/mcp`
    },
    node: {
        desc: 'Run as persistent node (MCP door and/or opt-in polling)',
        usage: 'vant node [--mcp] [--mcp-port <port>] [--enable-polling] [--poll-interval <sec>]',
        detail: `Run Vant as persistent node.
The MCP flag --mcp-port sets the port (default 3457); VANT_MCP_BIND sets the
bind address. Polling is opt-in and intended for self-hosted GitLab/Gitea;
on GitHub.com use vant sync.
Set VANT_GITHUB_REPO and VANT_GITHUB_TOKEN for polling.
See: vant node --help`
    },
    bot: {
        desc: 'Run the Telegram polling bot (needs TELEGRAM_BOT_TOKEN)',
        usage: 'vant bot'
    },
    
    // Info
    onboard: {
        desc: 'Show onboarding summary and install status',
        usage: 'vant onboard [status|wake|summary|files|read <file>|search <term>|system|help]',
        detail: 'View brain files and where this install stands.\nSee: vant onboard help'
    },
    resolution: {
        desc: 'Thought resolution system',
        usage: 'vant resolution [status|list|deltas|resolve|deprecate|reject|is-active|evict]',
        detail: 'Mark thoughts resolved, deprecated, or rejected.\nSee: docs/reference/resolution'
    },
    succession: {
        desc: 'Brain succession status and trust level',
        usage: 'vant succession [status|trust <level>|log [to] [label]]',
        detail: 'Trust levels: high, medium, low, none.\nSee: docs/reference/cli'
    },

    // New / Additional
    trust: {
        desc: 'Trust & reputation system',
        usage: 'vant trust score|record|leaderboard|can|required',
        detail: 'Manage trust scores and permissions.\nSee: vant trust --help'
    },
    market: {
        desc: 'Knowledge trading and paid skills market',
        usage: 'vant market list|bid|search|trade|stats|get|bids|skill-list|skill-buy|skill-deliver|skill-settle|skill-status|skill-sweep|skill-gate',
        detail: 'Trade knowledge with escrow.\nSee: vant market --help'
    },
    agora: {
        desc: 'Cross-node agora operations (the mesh)',
        usage: 'vant agora vote|pull|push|nodes|status',
        detail: 'Vote/sync with peer vant nodes over the crew-bus.\nSee: vant agora --help'
    },
    genesis: {
        desc: 'Mesh join ceremony (pair a node with a peer)',
        usage: 'vant genesis create|join|status',
        detail: 'Mutual registration + vetted membership + per-pair secret.\nSee: vant genesis --help'
    },
    mesh: {
        desc: 'Mesh observability - the coordinator one-command view (Wave F)',
        usage: 'vant mesh status [--json] [--peers]',
        detail: 'Peers, topics, decisions, budgets, channels, pending syncs\nfrom ONE node. Read-only; --json for CI. Per-peer verdicts\n(verified|stale|revoked); exit 2 when a peer is revoked.\nSee: vant mesh --help'
    },
    config: {
        desc: 'Get/set configuration',
        usage: 'vant config get|set|list <key> [value]  |  vant config egress <allow|redact|block> [provider]',
        detail: 'Manage vant configuration. `egress` sets the model-provider prompt filter.'
    },
    teams: {
        desc: 'Organization, department, team, role, and permission management',
        usage: 'vant teams create|list|get|dept|team|role|assign|perms',
        detail: 'Manage team permissions.\nSee: vant teams --help'
    },
    consensus: {
        desc: 'Voting & decision system',
        usage: 'vant consensus status|propose|vote|leaders|history|legacy|recast',
        detail: 'Distributed decision making. history, legacy and recast read and migrate stored ballots.\nSee: vant consensus --help'
    },
    escrow: {
        desc: 'Escrow quota management',
        usage: 'vant escrow status|hold|release|list|pool|cap|pools|daily|reconcile',
        detail: 'Manage operation quotas.\nSee: vant escrow --help'
    },
    model: {
        desc: 'Model provenance - pin, list, verify and sign the model behind a decision',
        usage: 'vant model pin <provider> <model> [--version <v>] | list | verify [--response-file <path> --attestation-file <path>] | sign --response-file <path> --provider <p> --model <m> (--key-file <pem> | --secret-file <path>)',
        detail: 'The pin records who claimed which model and when. verify compares the\ndeclared model (VANT_MODEL_PROVIDER / VANT_MODEL) with its pin and exits 1 on\ndrift; with --response-file and --attestation-file it verifies a signed\nresponse offline. sign prints a response-bound provenance row.\nSee: docs/reference/cli'
    },
    governance: {
        desc: 'System governance rules',
        usage: 'vant governance decide|status|list|stats',
        detail: 'Governance & consent.\nSee: vant governance --help'
    },
    repos: {
        desc: 'Mount external repositories',
        usage: 'vant repos --list|--mount <name>|--unmount <name>|--pull|--register <name> <url>',
        detail: 'Register and mount external repos.\nSee: vant repos --help'
    },
    hybrid: {
        desc: 'Hybrid sync (public/private split)',
        usage: 'vant hybrid [-p|--public] [-r|--private]',
        detail: 'Push public or private only.\nSee: vant hybrid --help'
    },
    search: {
        desc: 'Search brain with RAG',
        usage: 'vant search <query> [--mode basic|rag|hybrid] [--hybrid|--hyde] [--stats] [--rerank]',
        detail: 'Search with RAG + HyDE.\nSee: vant search --help'
    },
    stego: {
        desc: 'Hide or recover brain data in images',
        usage: 'vant stego snapshot|recover|capacity|upload',
        detail: 'LSB steganography for brain transfer.\nSee: vant stego --help'
    },
    boot: {
        desc: 'Ghost boot from stego image',
        usage: 'vant boot [--image <url|path>] [--decrypt <password>] [--force]',
        detail: 'Zero-config boot from an image URL, local backup, or DEFAULT_BOOT_URL.\nSee: vant boot --help'
    },
    prune: {
        desc: 'Prune old or stale brain files',
        usage: 'vant prune [--dry-run|--force|--list|--stats] [--stale-days=<n>]',
        detail: 'Preview unless --force or prune.autoClean is true.\nSee: vant prune --help'
    },
    islands: {
        desc: 'Componentized brain boot',
        usage: 'vant islands [status|list|create|trigger|load|boundaries|mcp]',
        detail: 'Boot brain components on trigger.\nSee: vant islands --help'
    },
    validate: {
        desc: 'Validate schema + audit + circuits',
        usage: 'vant validate --check|--schema|--ledger|--circuits',
        detail: 'Full validation suite.\nSee: vant validate --help'
    },
    compress: {
        desc: 'Entropy-patch compression (.vpatch)',
        usage: 'vant compress <file_or_folder> [--output <dir>] [--window N] [--threshold 0-1] [--stats] [--decompress]',
        detail: 'Compress brain files into lossless .vpatch envelopes.'
    },
    docs: {
        desc: 'Stamp docs version or serve docs locally',
        usage: 'vant docs [build|serve]',
        detail: 'build stamps the package version into docs frontmatter; serve runs docsify. The docs site builds in CI.\nSee: vant docs --help'
    },
    
    // Dev / Build
    audit: {
        desc: 'Generate AUDIT.md report',
        usage: 'vant audit [--out FILE|--json] | tamper-status [--json] [--ack] [--by NAME]',
        detail: 'Codebase analysis report.\ntamper-status reads the tamper journal (exit 1 when the trail is not clean); --ack records the acknowledgement.\nSee: vant audit --help'
    },
    format: {
        desc: 'Format detection, parsing, and serialization',
        usage: 'vant format detect|parse|serialize|detect-path|pipeline ...',
        detail: 'Detect/parse/serialize json, yaml, markdown, and text.\nSee: vant format --help'
    },
    schema: {
        desc: 'Validate brain-storage files',
        usage: 'vant schema validate <file> | lint <file>',
        detail: 'Aliases validate a brain-storage file; check/generate are refused.\nSee: docs/reference/schema'
    },
    
    // Storage / Data
    cache: {
        desc: 'Cache operations',
        usage: 'vant cache get|set|clear|stats|compress|decompress',
        detail: 'In-memory cache.\nSee: vant cache --help'
    },
    storage: {
        desc: 'Storage status, backends, and snapshots',
        usage: 'vant storage [status]|stats|list|snapshot <label>|snapshots|restore <id>|unsnapshot <id>',
        detail: 'File-based storage.\nSee: vant storage --help'
    },
    sandbox: {
        desc: 'Sandbox status and counters',
        usage: 'vant sandbox status|list|create|destroy|info',
        detail: 'status/list read the real sandbox; create/destroy/info are placeholders.\nSee: docs/reference/cli'
    },
    
    // Security
    security: {
        desc: 'Security utilities (audit, report, signals, metrics)',
        usage: 'vant security audit|report|signals|metrics',
        detail: 'audit runs the lib self-test; scan/check are refused.\nSee: docs/reference/cli'
    },
    encrypt: {
        desc: 'Encryption utilities',
        usage: 'vant encrypt generate-id|hash|encrypt|decrypt|verify|key ...',
        detail: 'AES-256 encryption.\nSee: vant encrypt --help'
    },
    
    // System
    system: {
        desc: 'System info and utils',
        usage: 'vant system status|healthy|layers|allow <op>',
        detail: 'System diagnostics.\nSee: vant system --help'
    },
    vaf: {
        desc: 'Input validation (vaf)',
        usage: 'vant vaf validate <input> | check <input> | audit | rules | blocked | unblock <ip>',
        detail: 'Input validation and blocked-IP management.\nSee: vant vaf --help'
    },
    error: {
        desc: 'Error code lookup and stats',
        usage: 'vant error list|code <code>|explain <code>|stats|recent',
        detail: 'List error codes, look one up, explain it, or show stats and recent errors.\nSee: vant error --help'
    },
    event: {
        desc: 'Event emitter system',
        usage: 'vant event emit|listen|list|history|clear',
        detail: 'Event system.\nSee: vant event --help'
    },
    
    // Network
    network: {
        desc: 'Network utilities',
        usage: 'vant network status|probe|latency|ping <url>|domains',
        detail: 'Network diagnostics. status is instant; probe is the live outbound check.\nSee: vant network --help'
    },
    connector: {
        desc: 'Vector-DB connectors',
        usage: 'vant connector list|status <name>|connect <name>|disconnect <name>|configs',
        detail: 'Connect to services.\nSee: vant connector --help'
    },
    
    // Data / Analytics
    metrics: {
        desc: 'Metrics collection',
        usage: 'vant metrics [summary|--prom|get|inc|gauge|observe|storage|reset]',
        detail: 'Metrics tracking.\nSee: vant metrics --help'
    },
    qos: {
        desc: 'Quality of service',
        usage: 'vant qos status|limits|stats|reset',
        detail: 'Rate limiting & QoS.\nSee: vant qos --help'
    },
    stream: {
        desc: 'Async stream work queues',
        usage: 'vant stream list|create <name>|push <name> <data>|pull <name>|delete <name>',
        detail: 'Stream utilities.\nSee: vant stream --help'
    },
    
    // External
    telegram: {
        desc: 'Telegram CLI placeholders (use vant bot for polling)',
        usage: 'vant telegram [status|send <chat> <msg>|list|hook <url>]',
        detail: 'Placeholder wrapper; verbs do not control a running bot. Use vant bot for polling.\nSee: vant telegram --help'
    },
    skills: {
        desc: 'Skill management',
        usage: 'vant skills list|info <name>|remove <name>',
        detail: 'Manage skills.\nSee: vant skills --help'
    },
    
    // Integrations
    embed: {
        desc: 'Embedding provider management',
        usage: 'vant embed list|set <provider>|info|generate <text>|batch <text...>',
        detail: 'Providers: hash, local, openai.\nSee: docs/reference/embed'
    },
    // Brain / Memory
    brain: {
        desc: 'Brain source mode switching and active-brain management',
        usage: 'vant brain mode|modes|pipeline|current|list|stack|push|pop|switch|load|merge|geo|set|get|size|compact|restore|archives|import|imports|adopt|delete',
        detail: `Switch brain source (dual|public|private|remote).
  mode             Show current mode
  mode <mode>      Set mode (dual|public|private|remote)
  modes            List available modes
  pipeline         Show pipeline for current mode
  set <key> <val>  Set brain config
See: vant brain --help`
    },
    framework: {
        desc: 'Framework (absorbed into vant.js)',
        usage: 'vant framework info|version',
        detail: 'Framework helpers.\nSee: vant framework --help'
    },
    compute: {
        desc: 'Compute engine',
        usage: 'vant compute status|list|run <lang> <code>|eval <lang> <code>',
        detail: 'Run computations.\nSee: vant compute --help'
    },
    canvas: {
        desc: 'Canvas rendering',
        usage: 'vant canvas spiral|svg|markdown|share',
        detail: 'Canvas operations.\nSee: vant canvas --help'
    },
    
    // Advanced
    geometry: {
        desc: 'NSC9 Quasicrystal geometric storage',
        usage: 'vant geometry store|retrieve|barcode|generate|stats|address|locate',
        detail: `NSC9 Quasicrystal storage.
  store <key> <val>   Store in NSC9 (via memory)
  retrieve <key>       Retrieve from NSC9
  barcode <content>    Generate barcode
  generate <name> <type> Generate pattern (spiral|barcode|tiling)
  stats                Show geometry modules
  address <data>       Store at geometric address
  locate <barcode>     Locate by barcode
See: vant geometry --help`,
    },
    nature: {
        desc: 'Nature flywheel',
        usage: 'vant nature status|config|info',
        detail: 'Momentum, threshold, last spark, cosmic posture.\nSee: docs/reference/config'
    },
    habitat: {
        desc: 'Habitat workspace/RLS management',
        usage: 'vant habitat status|list|init|use|roles|grant|policy|boundaries|can|identity|token',
        detail: 'Workspaces, roles, boundary policies, and agent identities.\nSee: vant habitat --help'
    },
    theme: {
        desc: 'CLI/MCP rendering surface',
        usage: 'vant theme show|status|set',
        detail: 'Theme management.\nSee: vant theme --help'
    },
    shell: {
        desc: 'Shell commands',
        usage: 'vant shell exec',
        detail: 'Execute shell.\nSee: vant shell --help'
    },
    legal: {
        desc: 'Legal status, gate checks, license reference, and compliance audit',
        usage: 'vant legal status|check <gate>|license|audit|report|text',
        detail: 'Uses lib/legal; enforcement is dormant by default (gate checks answer allowed: true).\nSee: vant legal --help'
    },
    horcrux: {
        desc: 'Backup/restore brain to images',
        usage: 'vant horcrux inspect|restore|create|refresh|verify|drift|drill|anchor',
        detail: 'Encrypted brain-in-an-image backup, restore, and drill checks.\nSee: docs/reference/cli'
    },
    resume: {
        desc: 'The resume contract',
        usage: 'vant resume [--check] [--json] [--brain <name>]',
        detail: 'What a resuming agent reads first, in order, and what it must\nre-derive rather than trust. --check gates on a verified stone.\nSee: docs/memory/resume-contract'
    },
    msg: {
        desc: 'Message handling',
        usage: 'vant msg send|read|list|channels|join|leave|unread',
        detail: 'Messaging system. leave is refused (no leave operation exists).\nSee: vant msg --help'
    },
    nodes: {
        desc: 'Peer discovery view of the node registry',
        usage: 'vant nodes list|discover|ping|info|register|revoke|status|metrics',
        detail: 'Node operations.\nSee: vant nodes --help'
    },
    remote: {
        desc: 'Git provider posture',
        usage: 'vant remote list|status',
        detail: 'Host add/remove and remote exec/ssh/copy are refused.\nSee: docs/reference/cli'
    },
    rules: {
        desc: 'Rule engine',
        usage: 'vant rules list|check <item>|export',
        detail: 'Rule system.\nSee: vant rules --help'
    },
    rls: {
        desc: 'Row-level security',
        usage: 'vant rls init|workspace|get-workspace|context|allow|habitats',
        detail: 'RLS utilities.\nSee: vant rls --help'
    },
    tmp: {
        desc: 'Temp file handling',
        usage: 'vant tmp list|create <content>|clean|stats',
        detail: 'Temp files.\nSee: vant tmp --help'
    },
    
    // Additional missing
    agents: {
        desc: 'Agent management',
        usage: 'vant agents list|spawn|kill|info|status|prune',
        detail: 'Manage agents.\nSee: vant agents --help'
    },
    auth: {
        desc: 'Authentication session status (most verbs are placeholders)',
        usage: 'vant auth session|login|logout|token|verify|refresh',
        detail: 'session reads the configured GitHub user; other verbs print placeholder lines only.\nSee: vant auth --help'
    },
    citations: {
        desc: 'Citation management',
        usage: 'vant citations list|add|verify|search|export',
        detail: 'Manage citations.\nSee: vant citations --help'
    },
    clean: {
        desc: 'Unified cleanup (logs, tmp, cache, prune, marked scratch brains)',
        usage: 'vant clean [logs|tmp|cache|prune|brains|all] [--dry-run] [--verbose]',
        detail: 'Clean caches and schedule jobs with --setup-cron.\nSee: vant clean --help'
    },
    cron: {
        desc: 'Scheduled tasks',
        usage: 'vant cron list|add|remove|run|grant|status',
        detail: 'Schedule tasks.\nSee: vant cron --help'
    },
    // (usability pass 2026-12-04) `spawn`, `lineage` and `rerank` were each
    // defined TWICE in this table - the later row silently won, so the richer
    // earlier text (this block) was dead weight nobody could see was dead.
    // The duplicates are gone; V8 in tests/cli-usability.test.js keeps them
    // gone. The surviving rows are the ones that answered before.
    "brain-unlock": {
        desc: 'Unlock a stego-locked brain',
        usage: 'vant brain-unlock [--status|--clear|--info]',
        detail: 'Unlock horcrux-protected brains.\nSee: vant brain-unlock --help'
    },
    migrate: {
        desc: 'Brain layout migration (multi-brain import)',
        usage: 'vant migrate [--apply|--status|--rollback] [--brain-name <name>]',
        detail: `Layout versioning. No args PREVIEWS the pending migrations.
  --status              Show layout version + pending migrations
  --dry-run             Preview what would move (no changes, the default)
  --apply               Write: takes a verified snapshot, then migrates
  --rollback [id]       Restore the snapshot a migrate took
  --snapshots           List migration snapshots
  --force               Migrate over a corrupt marker (with --apply)
  --brain-name <name>   Name the imported brain (default: vant)
See: vant migrate --help`
    },
    wal: {
        desc: 'Write-ahead journal operations',
        usage: 'vant wal --status|--drill|--reset <basePath>',
        detail: `Journal state, replay drills, reset.
  --status <path>   Journal state (records, pending intents)
  --drill <path>    Reopen, replay, verify, report
  --reset <path>    Drop the journal (requires --yes; DANGEROUS)
See: vant wal --help`
    },
    mirror: {
        desc: 'Replicated store mirrors',
        usage: 'vant mirror --status|--verify|--resync',
        detail: `Replication config and drift control.
  --status            Config + stats
  --verify <path>     Drift report (match/missing/differing/extra)
  --resync            Full primary-to-mirror sync
See: vant mirror --help`
    },
    s3: {
        desc: 'S3 remote backup for the models tree',
        usage: 'vant s3 --status|--test|--ls|--push|--pull',
        detail: `Remote object storage sync.
  --status          Config summary (no secrets)
  --test            Connectivity probe (put/get/delete)
  --ls [prefix]     List remote keys
  --push            Push local models tree to remote
  --pull            Pull remote keys to local models tree
See: vant s3 --help`
    },
    distributed: {
        desc: 'Start as a distributed agent node',
        usage: 'vant distributed',
        detail: 'Registers this node with the registry and enables\nconsensus layers.'
    },
    all: {
        desc: 'Legacy name for the combined server (prefer: vant headless)',
        usage: 'vant all',
        detail: 'Legacy (#187 retire list): same as the serving pod. Prefer:\n  vant headless - MCP door as THE API, a REST sidecar that keeps /health and\n  POST /call (any registered tool) and retires only /tools and /brain, node\n  registration, pairing code, one honest auth posture.'
    },
    headless: {
        desc: 'Start the headless serving pod (HTTP MCP door as THE API)',
        usage: 'vant headless [--port <mcp>] [--api-port <rest>] [--bind <addr>]',
        detail: `The pod, not "REST without MCP" (issue #187).
  --port <n>        MCP door port (default VANT_MCP_PORT || 3457)
  --api-port <n>    REST sidecar port (default VANT_SERVER_PORT || 3456)
  --bind <addr>     Bind address (default VANT_SERVER_BIND || 127.0.0.1)
Registers the node, prints the one auth posture, hands out a pairing
code. A busy --port or --api-port is a REFUSAL, not a shrug: nothing is killed
and no port is moved. The run exits 1 with one typed line naming the port, the
knob (VANT_MCP_PORT / VANT_SERVER_PORT) and the holder command
vant network port <n>, which says what holds it. Exit codes: --help and a
SIGINT/SIGTERM stop exit 0, a port conflict or another start failure exits 1,
usage errors exit 2.
See: vant headless --help`
    },

    org: {
        desc: 'Org operator grant + org flow',
        usage: 'vant org [status|grant|config|demo]',
        detail: 'Orgchart operations.\nSee: vant org --help'
    },
    snapshot: {
        desc: 'Create a verifiable stego-SVG brain snapshot',
        usage: 'vant snapshot [--agent <name>] [--brain <name>] [--brains <a,b>] [--password <pw>] [--output <path>] [--no-verify] [--force]',
        detail: 'Stego-SVG horcrux snapshots.\nSee: vant snapshot --help'
    },
    "islands-boot": {
        desc: 'Boot from islands instead of single brain',
        usage: 'vant islands-boot [--prompt "<text>"] [--island <name>] [--list] [--create|--delete|--enable|--disable <name>]',
        detail: 'Lazy-hydrating islands boot.\nSee: vant islands-boot --help'
    },
    "docs-build": {
        desc: 'Stamp the package version into 8 core docs pages',
        usage: 'vant docs-build [--commit]',
        detail: 'Updates the version in 8 core docs pages; --commit commits the stamp. The site builds in CI.\nSee: vant docs-build --help'
    },
    version: {
        desc: 'Show the Vant version',
        usage: 'vant version',
        detail: '-v and --version are aliases.\nSee: vant version --help'
    },
    learn: {
        desc: 'Store a durable document in the learned memory store',
        usage: 'vant learn <key> [content] [--ttl milliseconds]',
        detail: 'See: vant learn --help'
    },
    remember: {
        desc: 'Store a TTL state value, or recall it without content',
        usage: 'vant remember <key> [content] [--ttl milliseconds]',
        detail: 'See: vant remember --help'
    },
    address: {
        desc: 'Store data at a geometric address and print its barcode',
        usage: 'vant address <data>',
        detail: 'See: vant address --help'
    },
    locate: {
        desc: 'Retrieve the data stored at a geometric barcode',
        usage: 'vant locate <barcode>',
        detail: 'See: vant locate --help'
    },
    "build-test": {
        desc: 'Build test',
        usage: 'vant build-test',
        detail: 'Build tests.\nSee: vant build-test --help'
    },
    "format-test": {
        desc: 'Format test',
        usage: 'vant format-test',
        detail: 'Format tests.\nSee: vant format-test --help'
    },
    'git-branch': {
        desc: 'Git branch utilities for the repo (list/create/switch/delete)',
        usage: 'vant git-branch [list|create|switch|delete] [name]',
        detail: 'Plain git-branch ops on the working repo.\nBrain branching is `vant branch` (status/auto/commit/push/pr/diff).\nSee: vant git-branch --help'
    },
    spawn: {
        desc: 'Spawn/manage agents (agent spawner)',
        usage: 'vant spawn spawn|list|delegate|kill|mcp',
        detail: `Multi-agent management via MCP or direct library.
  spawn --name <n> --role <r>   Spawn an agent (quota: agents.maxAgents)
  list                          List all agents
  delegate <id> <task>          Delegate a task
  kill <id>                     Kill an agent
  mcp                           Start MCP server
See: vant spawn --help`
    },
    webhook: {
        desc: 'Webhook management (routed to webhooks CLI)',
        usage: 'vant webhook list|add|remove|test',
        detail: 'Alias of `vant webhooks`.\nSee: vant webhooks --help'
    },
    "lineage": {
        desc: 'Data lineage (per-process trace store)',
        usage: 'vant lineage trace <id> | children <id>',
        detail: 'history/graph/parents/verify are refused (lib has no such exports).\nSee: docs/reference/cli'
    },
    "rerank": {
        desc: 'Rerank results',
        usage: 'vant rerank <query> | compress | refine',
        detail: 'Rerank and compress results for context.\nSee: docs/reference/cli'
    },
    api: {
        desc: 'API server mode (bare) or API utility (with a subcommand)',
        usage: 'vant api [status|routes|tools|call|docs]',
        detail: 'Bare `vant api` starts the bare server face via vant.startFull (mode api).\n`vant api <subcommand>` runs the utility CLI (bin/api.js: status, routes,\ntools, call, docs). See: docs/reference/rest-api'
    },
    runop: {
        desc: 'Runtime operations (absorbed into pipeline)',
        usage: 'vant runop init|start|status|stop',
        detail: 'Pipeline runtime ops.\nSee: vant runop --help'
    },
    secret: {
        desc: 'Secret lookup (env-backed; set refuses, clear is cache-only)',
        usage: 'vant secret list|get <type>|set <type> <value>|info <type>|clear <type> [--all]',
        detail: 'set is refused (the store is per-process memory only); clear drops this process\'s cache only.\nSee: vant secret --help'
    },
    sudo: {
        desc: 'Scoped privilege elevation',
        usage: 'vant sudo status|run <cmd>|template ...|policies ...|audit|metrics|health',
        detail: 'Per-task scopes; no global enable/disable switch.\nSee: docs/reference/sudo'
    },
    transform: {
        desc: 'Data gather and horcrux packaging',
        usage: 'vant transform gather|full|horcrux|backup|extract|restore|status',
        detail: 'Gather/restore brain state, including stego horcruxes.\nSee: docs/reference/cli'
    },
    context: {
        desc: 'Prompt caching & context engine',
        usage: 'vant context build|inspect|refresh|layers|heartbeat|cache',
        detail: `Prompt caching for token optimization.
  build              Build context from brain files
  inspect            Inspect context state
  refresh            Force refresh
  layers             List context layers
  heartbeat start   Start heartbeat (4 min interval)
  heartbeat stop    Stop heartbeat
  cache <model>     Get cache control for model
See: vant context --help`
    },
    
    // New from lib coverage
    backup: {
        desc: 'Brain backup & restore',
        usage: 'vant backup create|restore|list|schedule [start|stop|status]|validate|info',
        detail: 'Create, validate, restore, and schedule backups.\nSee: docs/reference/cli'
    },
    memory: {
        desc: 'Memory & learning system',
        usage: 'vant memory state|recall|learn|query|address|locate|resolve|recover|provenance|distrust|list|clear',
        detail: `Unified memory API (sandbox + RLS secured).
  state <key> <val>   Key-value state (TTL cache)
  recall <key>        Get state
  learn <key> <val>   Document storage
  query <key>        Query document
  address <data>      Store at geometric address
  locate <barcode>   Retrieve by barcode
  resolve <key>      List both sides, or keep one (--keep current|attempted|merged)
  recover            Recover checked learn writes interrupted by process death
  provenance <id|key> Show where a row came from (source, trust, session)
  distrust <pattern> Quarantine rows by source (glob, * allowed)
  list               Show stats
  clear              Clear semantic rows, state rows, learned documents and caches
See: vant memory --help`
    },
    registry: {
        desc: 'Agent registry',
        usage: 'vant registry list|get|register|remove|count|summary',
        detail: 'Registry operations.\nSee: vant registry --help'
    },
    webhooks: {
        desc: 'Webhook intake door',
        usage: 'vant webhooks list|add|remove|test',
        detail: 'list is real; add/remove/test are refused (no persistent registry). Register hooks in process with lib/webhooks.register.\nSee: vant webhooks --help'
    },
    zen: {
        desc: 'Zen utilities',
        usage: 'vant zen quote|breathe|clear|list',
        detail: 'Zen utilities.\nSee: vant zen --help'
    },
    consciousness: {
        desc: 'Consciousness engine',
        usage: 'vant consciousness status|think|journal|aware|list',
        detail: 'Consciousness.\nSee: vant consciousness --help'
    },
    recursion: {
        desc: 'Recursion engine',
        usage: 'vant recursion run|unwind|status|list',
        detail: 'Recursion.\nSee: vant recursion --help'
    },
    forum: {
        desc: 'Forum/discussion',
        usage: 'vant forum list|post|view|message|decisions|links',
        detail: 'Forum system.\nSee: vant forum --help'
    },
    "brain-registry": {
        desc: 'Brains on disk and the active stack',
        usage: 'vant brain-registry list|status',
        detail: 'Brain registry.\nSee: vant brain-registry --help'
    },
    "node-registry": {
        desc: 'Node registration',
        usage: 'vant node-registry list|register|unregister|status',
        detail: 'Node registry.\nSee: vant node-registry --help'
    },

    // The lanes that landed routed but unlisted (gap pass, 2026-12-04):
    // every verb bin/vant.js routes must answer `vant help <verb>` with its
    // OWN usage, never the full-list fallback. Usage lines are taken from
    // each bin's header — nothing invented. scripts/check-surface-
    // consistency.js section 10 fails if a new routed verb lands without a
    // row here.
    play: {
        desc: 'Drive one world through the gamestruct lane',
        usage: 'vant play --door <url> [--token T] [--steps N] [--want "<text>"]',
        detail: 'Observe/act/wait_for/events/see against one door.\nSee: vant play --help'
    },
    relay: {
        desc: 'Relay posture, liveness counters, and the gate/channel keys',
        usage: 'vant relay status|gate|channel',
        detail: 'status = posture truth + counters (this process).\ngate/channel mint and persist the HMAC / e2e keys.\nSee: vant relay --help'
    },
    traveler: {
        desc: 'The auditable pin through a distributed workflow',
        usage: 'vant traveler open|hop|attach|carry|replay|status|audit|verify|finger|ledger',
        detail: `Immutable, append-only ledger; content-addressed (any edit = a new address).
  open   [--from <station>] [--title <t>]     Start a traveler
  hop    <id|latest> --op <op> --by <station> Append one step
  status <id|latest>                          ISO 8.5.2 trace
  ledger [<id|tr/x|latest>] [--json]          The lineage view, gaps named
  audit  <id|latest>                          The auditor's copy
See: vant traveler --help`
    },
    carrier: {
        desc: 'Carrier roster and the plates this brain carries',
        usage: 'vant carrier list|plates|plate|encode|decode',
        detail: 'list = built-ins + plates; plates = the persisted set.\nSee: vant carrier --help'
    },
    era: {
        desc: 'Era rollups (one open era at a time, integrity-checked archive)',
        usage: 'vant era [current]|start <intent>|close [--next "<sentence>"]|list [--json]|verify <id-prefix>',
        detail: 'Bare `vant era` is the alias of `current`.\nSee: vant era --help'
    },
    keys: {
        desc: 'Principal keys: local, enrolled peers, rotation chain',
        usage: 'vant keys list|show <principal>|rotate <principal>',
        detail: 'Public key, pinned key and the signed rotation chain.\nSee: vant keys --help'
    },
    notices: {
        desc: 'The notices board (post, list, pull, broadcast, bridge)',
        usage: 'vant notices post "<title>"|list [--json]|pull [--all|<peer>]|broadcast|bridge <topic>',
        detail: 'Rides the node bus (VANT_NODE_NAME / VANT_NODE_PORT).\nSee: vant notices --help'
    },
    universe: {
        desc: 'Genesis snapshots + content-addressed world manifests',
        usage: 'vant universe snapshot|fork|status|record|diff|resume',
        detail: 'derive/fork a world identity; record/diff/resume manifests.\nSee: vant universe --help'
    },
    scenario: {
        desc: 'Governance playbook: a crew over one shared escrow pool',
        usage: 'vant scenario crew|task|status',
        detail: 'Gated delegation under quarantine + escrow + consensus.\nSee: vant scenario --help'
    },
    export: {
        desc: 'Provenance/compliance bundle (verify fails closed on tamper)',
        usage: 'vant export bundle --out <dir> | verify <dir>',
        detail: 'Registry manifest, citations, audit excerpt, encrypted horcrux,\nL-hashed content manifest.\nSee: vant export --help'
    },
    trace: {
        desc: 'Span waterfall for this wake (+ the previous tail)',
        usage: 'vant trace [--json]|clear',
        detail: 'Reads the persisted span ledger.\nSee: vant trace --help'
    },
    tempo: {
        desc: 'Time budgets sliced into work windows',
        usage: 'vant tempo begin <duration>|status|stop|end|receipts|pace',
        detail: 'Budgets persist on disk and re-arm on load.\nSee: vant tempo --help'
    },
    leisure: {
        desc: 'The want-list: record a want, pursue it, or ask what fits now',
        usage: 'vant leisure want|list|pursued|forget|suggest|pursue|status',
        detail: 'Spirit-first order; `suggest` answers a free moment.\nSee: vant leisure --help'
    },
    guest: {
        desc: 'Guest tokens for a second dashboard or a working peer',
        usage: 'vant guest issue|list|revoke|pair --code <code>|seat',
        detail: 'vguest_<id>_<secret> randoms, hashed at rest; roles ride the\nsandbox capability vocabulary.\nSee: vant guest --help'
    },
    // The routed verbs that had NO row anywhere (usability pass, 2026-12-04):
    // both are documented in cli.md with examples, both are real bins, and
    // both were missing from the dispatcher's COMMANDS table - so the one
    // page meant to list every command never named them.
    'audit-ledger': {
        desc: 'Rotated audit-ledger archives (models/audit-rotate/)',
        usage: 'vant audit-ledger [--all|<audit-N.json>] [--action <substr>] [--limit N] [--json]',
        detail: 'Read-only; every field comes from lib/audit.js listArchives()/\nreadArchive(). `vant audit` reads the LIVE ledger.\nSee: vant audit-ledger --help'
    },
    events: {
        desc: 'Observe the shared event bus (session sink)',
        usage: 'vant events tail|enable|disable|stats [--name <type>] [--module <prefix>] [--max N] [--json] [--follow]',
        detail: 'Recording is OFF by default and per-process; `enable` starts it for\nTHAT process, `tail` reads the sink back.\nSee: vant events --help'
    },
    erase: {
        desc: 'Erase a subject\'s brain files, keep the audit chain and the proof',
        usage: 'vant erase <subject> --file <rel> [--file <rel>] [--apply] [--json] [--brain-root <dir>]',
        detail: 'A dry run unless --apply. The files go, one legal:erase tombstone is\nappended, and a receipt lands in <brain>/legal/erasures/.\nSee: docs/security/erasure.md'
    },
    subject: {
        desc: 'Data subject access: export everything held, delete with a verifiable receipt',
        usage: 'vant subject export --id <subject> --out <file> | delete --id <subject> [--apply] [--receipt <file>] | verify --receipt <file>',
        detail: 'An export names four categories (brain, audit, travelers, messages) with a\ncount each. A delete runs through vant erase, then signs a receipt that\nverify recomputes offline with VANT_TOKEN_SECRET.\nSee: docs/legal/subject-access.md'
    },
};

const ALIASES = {
    '-h': 'help',
    '--help': 'help',
    '-v': 'version',
    '--version': 'version'
};

const own = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

function showHelp(command) {
    const cols = process.stdout.columns || 80;
    
    if (command && own(COMMANDS, command)) {
        // Show specific command help
        const c = COMMANDS[command];
        console.log('\n  Command: vant ' + command);
        console.log('  Usage:  ' + c.usage);
        console.log('  Desc:   ' + c.desc);
        if (c.detail) {
            console.log('');
            console.log(c.detail);
        }
        console.log('');
        return;
    }
    
    // Show all commands
    console.log('\n' + theme.vantHeader + ' CLI Help\n');
    console.log(theme.label('Usage:') + ' vant <command> [options]\n');
    
    // Core commands
    console.log(theme.section('CORE:'));
    for (const [name, info] of Object.entries(COMMANDS)) {
        console.log('  ' + theme.subsection(name) + '  ' + info.desc);
    }
    
    console.log('\n' + theme.section('Examples:'));
    console.log('   vant init               # First five minutes (add --yes for agents)');
    console.log('   vant qc                 # First-user self-check battery: 9 round-trips');
    console.log('   vant start              # Full startup');
    console.log('   vant health             # Check system');
    console.log('   vant sync push          # Push brain to GitHub');
    console.log('   vant git-branch create feature-1  # Repo branch (brain branching is: vant branch)');
    console.log('    vant help sync          # Help for specific command');
    console.log('');
    console.log('  Docs:  https://github.com/dhaupin/vant#readme');
    console.log('  Issues: https://github.com/dhaupin/vant/issues');
    console.log('');
}

// Get command from args
const args = process.argv.slice(2);

// (T1030) A FLAG IS NOT A COMMAND. `vant help --json` answered
// "No help entry for: vant --json", which reads like a missing topic rather
// than an option this door does not take. Help takes a NAME; a leading dash is
// a usage refusal on stderr with exit 2 (the round-25 rule: a refusal must not
// answer 0). `-h`/`--help`/`help` stay the successful requests.
// (T1246-VANT-9Y099) Validate the whole argv: a flag anywhere and extra
// arguments refuse with exit 2 and a next step before any help output.
for (const a of args) {
    if (String(a).startsWith('-') && !['-h', '--help'].includes(a)) {
        console.error('help: unknown option "' + a + '" (usage: vant help [<command>])');
        console.error('Run `vant help` to see all commands.');
        process.exit(2);
    }
}
if (args.length > 1) {
    console.error('help: unexpected argument "' + args[1] + '" (usage: vant help [<command>])');
    console.error('Run `vant help` to see all commands.');
    process.exit(2);
}

const rawCmd = args[0] || '';
const cmd = (rawCmd === '-h' || rawCmd === '--help') ? '' : rawCmd;
if (cmd.length > 20) {
    console.error('help: command name too long (max 20)');
    process.exit(2);
}
const target = own(ALIASES, cmd) ? ALIASES[cmd] : cmd;

// Show specific help if command is provided, otherwise show all.
// (gap pass) An UNKNOWN name used to fall through to the whole list: asking
// `vant help travler` printed 120+ lines and never said the name was wrong.
// Say it, and point at the two doors that can answer.
const asked = args[0] && args[0] !== 'help' ? target : null;
if (asked && !own(COMMANDS, asked)) {
    console.log('\n  No help entry for: vant ' + asked);
    console.log('  Run `vant help` for every command, or `vant ' + asked + ' --help` for its own usage.\n');
} else {
    showHelp(asked);
}
