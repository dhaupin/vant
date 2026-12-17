/**
 * Vant Help Command
 * Shows all available commands with descriptions
 */

const vaf = require("../lib/vaf");
const theme = require("../lib/theme");
const path = require('path');
const fs = require('fs');

const COMMANDS = {
    // Core
    init: {
        desc: 'First five minutes - config.ini, .env, operator grant, cheatsheet',
        usage: 'vant init [--yes]',
        detail: 'Non-interactive by default when stdin is not a terminal (agents).\nSee: docs/getting-started/quick-start'
    },
    qc: {
        desc: 'First-user battery - 9 end-to-end round-trips',
        usage: 'vant qc',
        detail: 'memory, sync --status, governance, forum, encrypt, horcrux, universe,\nescrow and config, each in a fresh process. All green = the install works.'
    },
    doctor: {
        desc: 'Hardening self-check - 10 checks, unknown is not a pass',
        usage: 'vant doctor --security [--json]',
        detail: 'Exit 0 = ok or warn, 1 = fail, 2 = unknown (a check could not\nread its input), 3 = usage. See: docs/operations/doctor-security'
    },
    start: {
        desc: 'Full startup - health → sync → load → run',
        usage: 'vant start'
    },
    sync: {
        desc: 'Pull/push brain from/to GitHub',
        usage: 'vant sync [push|pull]'
    },
    health: {
        desc: 'System diagnostics and model check',
        usage: 'vant health'
    },
    load: {
        desc: 'Load brain from models/private or custom path',
        usage: 'vant load [version]'
    },
    run: {
        desc: 'Start runtime (long-running agent loop)',
        usage: 'vant run'
    },
    
    // Info
    test: {
        desc: 'Run build tests',
        usage: 'vant test'
    },
    'test-all': {
        desc: '17-check CLI self-test (health/search/islands/lib exports)',
        usage: 'vant test-all',
        detail: 'Runs from any directory; exit 1 on any failure.\nSee: vant test-all --help'
    },
    tools: {
        desc: 'List or change the MCP tool tier (core, extended, admin)',
        usage: 'vant tools [list [--tier] [--json] | enable [--grant] <name> | disable <name>]',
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
        usage: 'vant changelog'
    },
    summary: {
        desc: 'Session summary - memory, state, stats',
        usage: 'vant summary'
    },
    watch: {
        desc: 'Monitor GitHub for changes (poll)',
        usage: 'vant watch [interval]'
    },
    help: {
        desc: 'Show this help message',
        usage: 'vant help [command]'
    },
    
    // Maintenance
    setup: {
        desc: 'Interactive setup wizard',
        usage: 'vant setup'
    },
    update: {
        desc: 'Check for new Vant releases',
        usage: 'vant update'
    },
    rate: {
        desc: 'Show GitHub API rate limit status',
        usage: 'vant rate'
    },
    bump: {
        desc: 'Bump version and tag release',
        usage: 'vant bump [major|minor|patch]'
    },
    
    // Advanced
    lock: {
        desc: 'Brain write lock (multi-agent safety)',
        usage: 'vant lock [acquire|release|status|force]',
        detail: `Brain lock for multi-agent writes.
  acquire - Acquire lock (returns token)
  release - Release lock (using token)
  status   - Show lock status
  force    - Force release (admin)
See: vant lock --help`
    },
    branch: {
        desc: 'Brain branch manager (auto-commit/push brain writes)',
        usage: 'vant branch status|auto|commit|push|pr',
        detail: 'Git-backed brain branching.\nSee: vant branch --help'
    },
    
    // Integrations
    server: {
        desc: 'HTTP/HTTPS server with security chain',
        usage: 'vant server [--port <port>] [--host <host>] [--cert <path>] [--key <path>]',
        detail: `Run Vant HTTP/HTTPS server.

Options:
  -p, --port <port>    Server port (default: 3456)
  -h, --host <host>    Bind address (default: 127.0.0.1)
  -c, --cert <path>    TLS certificate path
  -k, --key <path>    TLS key path
  -i, --insecure      Allow HTTP (dev only)
  -a, --auth          Require API key

Set VANT_API_KEY to require authentication.
See: vant server --help`,
    },
    mcp: {
        desc: 'Run MCP server for AI tools (use --help for auth)',
        usage: 'vant mcp [--server|--stdio]',
        detail: `Run MCP server for AI tool access.
Set VANT_MCP_API_KEY to enable auth.
See: vant mcp --help`
    },
    node: {
        desc: 'Run as persistent node (polls GitHub)',
        usage: 'vant node [--mcp] [--poll-interval=60]',
        detail: `Run Vant as persistent node.
Set VANT_GITHUB_REPO and VANT_GITHUB_TOKEN.
See: vant node --help`
    },
    bot: {
        desc: 'Run Telegram bot',
        usage: 'vant bot'
    },
    
    // Info
    onboard: {
        desc: 'Show onboarding summary',
        usage: 'vant onboard [files|read|search]',
        detail: 'View brain files.\nSee: vant onboard help'
    },
    resolution: {
        desc: 'Thought resolution system',
        usage: 'vant resolution [status|list|resolve|deprecate|reject]',
        detail: 'Mark thoughts resolved.\nSee: vant resolution help'
    },
    succession: {
        desc: 'Brain succession status',
        usage: 'vant succession [status|trust|log]',
        detail: 'Manage brain trust levels.\nSee: vant succession help'
    },

    // New / Additional
    trust: {
        desc: 'Trust & reputation system',
        usage: 'vant trust score|record|leaderboard|can|required',
        detail: 'Manage trust scores and permissions.\nSee: vant trust --help'
    },
    market: {
        desc: 'Knowledge trading market',
        usage: 'vant market list|bid|search|trade|stats',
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
        desc: 'Mesh observability — the coordinator one-command view (Wave F)',
        usage: 'vant mesh status [--json]',
        detail: 'Peers, topics, decisions, budgets, channels, pending syncs\nfrom ONE node. Read-only; --json for CI. Per-peer verdicts\n(verified|stale|revoked); exit 2 when a peer is revoked.\nSee: vant mesh --help'
    },
    config: {
        desc: 'Get/set configuration',
        usage: 'vant config get|set|list <key> [value]  |  vant config egress <allow|redact|block> [provider]',
        detail: 'Manage vant configuration. `egress` sets the model-provider prompt filter.'
    },
    teams: {
        desc: 'Team permissions & roles',
        usage: 'vant teams list|add|remove|perm',
        detail: 'Manage team permissions.\nSee: vant teams --help'
    },
    consensus: {
        desc: 'Voting & decision system',
        usage: 'vant consensus vote|propose|results',
        detail: 'Distributed decision making.\nSee: vant consensus --help'
    },
    escrow: {
        desc: 'Escrow quota management',
        usage: 'vant escrow status|hold|release',
        detail: 'Manage operation quotas.\nSee: vant escrow --help'
    },
    model: {
        desc: 'Model provenance - pin, list and verify the model behind a decision',
        usage: 'vant model pin <provider> <model> [--version <v>] | list | verify',
        detail: 'The pin records who claimed which model and when. verify compares the\ndeclared model (VANT_MODEL_PROVIDER / VANT_MODEL) with its pin and exits 1 on\ndrift. See: docs/reference/cli'
    },
    governance: {
        desc: 'System governance rules',
        usage: 'vant governance check|set',
        detail: 'Governance & consent.\nSee: vant governance --help'
    },
    repos: {
        desc: 'Mount external repositories',
        usage: 'vant repos --list|--mount|--pull',
        detail: 'Register and mount external repos.\nSee: vant repos --help'
    },
    hybrid: {
        desc: 'Hybrid sync (public/private split)',
        usage: 'vant hybrid [-p|--public] [-r|--private]',
        detail: 'Push public or private only.\nSee: vant hybrid --help'
    },
    search: {
        desc: 'Search brain with RAG',
        usage: 'vant search [query]|--hybrid|--hyde',
        detail: 'Search with RAG + HyDE.\nSee: vant search --help'
    },
    stego: {
        desc: 'Encode/decode brain in images',
        usage: 'vant stego encode|decode|snapshot|capacity',
        detail: 'LSB steganography for brain transfer.\nSee: vant stego --help'
    },
    boot: {
        desc: 'Ghost boot from stego image',
        usage: 'vant boot --image <url>',
        detail: 'Zero-config boot from image URL.\nSee: vant boot --help'
    },
    prune: {
        desc: 'Prune brain to LTC',
        usage: 'vant prune [--dry-run|--force]',
        detail: 'Generate LTC (Less Than Context).\nSee: vant prune --help'
    },
    islands: {
        desc: 'Componentized brain boot',
        usage: 'vant islands --list|--island|--prompt',
        detail: 'Boot brain components on trigger.\nSee: vant islands --help'
    },
    validate: {
        desc: 'Validate schema + audit + circuits',
        usage: 'vant validate --check',
        detail: 'Full validation suite.\nSee: vant validate --help'
    },
    compress: {
        desc: 'Compress brain for transfer',
        usage: 'vant compress',
        detail: 'Compress brain to minimal form.'
    },
    docs: {
        desc: 'Build docs for release',
        usage: 'vant docs',
        detail: 'Generate documentation.'
    },
    
    // Dev / Build
    audit: {
        desc: 'Generate AUDIT.md report',
        usage: 'vant audit [--out FILE]',
        detail: 'Codebase analysis report.\nSee: vant audit --help'
    },
    format: {
        desc: 'Format code with prettier',
        usage: 'vant format [--check]',
        detail: 'Format all JS files.\nSee: vant format --help'
    },
    schema: {
        desc: 'Validate JSON schemas',
        usage: 'vant schema validate',
        detail: 'Validate schema files.\nSee: vant schema --help'
    },
    
    // Storage / Data
    cache: {
        desc: 'Cache operations',
        usage: 'vant cache get|set|clear',
        detail: 'In-memory cache.\nSee: vant cache --help'
    },
    storage: {
        desc: 'Persistent storage',
        usage: 'vant storage get|set|list',
        detail: 'File-based storage.\nSee: vant storage --help'
    },
    sandbox: {
        desc: 'Sandbox permissions',
        usage: 'vant sandbox allow|deny|status',
        detail: 'Manage sandbox capabilities.\nSee: vant sandbox --help'
    },
    
    // Security
    security: {
        desc: 'Security utilities',
        usage: 'vant security scan|check',
        detail: 'Security scanning.\nSee: vant security --help'
    },
    encrypt: {
        desc: 'Encrypt/decrypt files',
        usage: 'vant encrypt <file>',
        detail: 'AES-256 encryption.\nSee: vant encrypt --help'
    },
    
    // System
    system: {
        desc: 'System info and utils',
        usage: 'vant system info',
        detail: 'System diagnostics.\nSee: vant system --help'
    },
    vaf: {
        desc: 'Validate input (vaf)',
        usage: 'vant vaf check|validate',
        detail: 'Input validation.\nSee: vant vaf --help'
    },
    error: {
        desc: 'Error handling utilities',
        usage: 'vant error handle|parse',
        detail: 'Error utilities.\nSee: vant error --help'
    },
    event: {
        desc: 'Event emitter system',
        usage: 'vant event emit|listen',
        detail: 'Event system.\nSee: vant event --help'
    },
    
    // Network
    network: {
        desc: 'Network utilities',
        usage: 'vant network status',
        detail: 'Network diagnostics.\nSee: vant network --help'
    },
    connector: {
        desc: 'External service connectors',
        usage: 'vant connector list|add',
        detail: 'Connect to services.\nSee: vant connector --help'
    },
    
    // Data / Analytics
    metrics: {
        desc: 'Metrics collection',
        usage: 'vant metrics get|set',
        detail: 'Metrics tracking.\nSee: vant metrics --help'
    },
    qos: {
        desc: 'Quality of service',
        usage: 'vant qos status|limits',
        detail: 'Rate limiting & QoS.\nSee: vant qos --help'
    },
    stream: {
        desc: 'Stream processing',
        usage: 'vant stream process',
        detail: 'Stream utilities.\nSee: vant stream --help'
    },
    
    // External
    telegram: {
        desc: 'Telegram bot',
        usage: 'vant telegram start',
        detail: 'Run Telegram bot.\nSee: vant telegram --help'
    },
    skills: {
        desc: 'Skill management',
        usage: 'vant skills list|add',
        detail: 'Manage skills.\nSee: vant skills --help'
    },
    
    // Integrations
    embed: {
        desc: 'Embed brain in images',
        usage: 'vant embed encode|decode',
        detail: 'Steganography embed.\nSee: vant embed --help'
    },
    // Brain / Memory
    brain: {
        desc: 'Brain source mode switching',
        usage: 'vant brain mode|modes|pipeline|set',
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
        usage: 'vant compute run',
        detail: 'Run computations.\nSee: vant compute --help'
    },
    canvas: {
        desc: 'Canvas rendering',
        usage: 'vant canvas render',
        detail: 'Canvas operations.\nSee: vant canvas --help'
    },
    
    // Advanced
    geometry: {
        desc: 'NSC9 Quasicrystal geometric storage',
        usage: 'vant geometry store <key> <value>',
        detail: `NSC9 Quasicrystal storage.
  store <key> <val>   Store in NSC9 (via memory)
  retrieve <key>       Retrieve from NSC9
  barcode <content>    Generate barcode
  address <data>       Store at geometric address
  locate <barcode>     Locate by barcode
See: vant geometry --help`,
    },
    nature: {
        desc: 'Nature simulation',
        usage: 'vant nature simulate',
        detail: 'Nature algorithms.\nSee: vant nature --help'
    },
    habitat: {
        desc: 'Habitat simulation',
        usage: 'vant habitat run',
        detail: 'Habitat engine.\nSee: vant habitat --help'
    },
    theme: {
        desc: 'Theme utilities',
        usage: 'vant theme get|set',
        detail: 'Theme management.\nSee: vant theme --help'
    },
    shell: {
        desc: 'Shell commands',
        usage: 'vant shell exec',
        detail: 'Execute shell.\nSee: vant shell --help'
    },
    legal: {
        desc: 'Legal/compliance utils',
        usage: 'vant legal check',
        detail: 'Compliance tools.\nSee: vant legal --help'
    },
    horcrux: {
        desc: 'Split brain into shards',
        usage: 'vant horcrux split|join',
        detail: 'Shard brain.\nSee: vant horcrux --help'
    },
    msg: {
        desc: 'Message handling',
        usage: 'vant msg send|receive',
        detail: 'Messaging system.\nSee: vant msg --help'
    },
    nodes: {
        desc: 'Node management',
        usage: 'vant nodes list|add',
        detail: 'Node operations.\nSee: vant nodes --help'
    },
    remote: {
        desc: 'Remote operations',
        usage: 'vant remote connect',
        detail: 'Remote access.\nSee: vant remote --help'
    },
    rules: {
        desc: 'Rule engine',
        usage: 'vant rules evaluate',
        detail: 'Rule system.\nSee: vant rules --help'
    },
    rls: {
        desc: 'Row-level security',
        usage: 'vant rls check',
        detail: 'RLS utilities.\nSee: vant rls --help'
    },
    tmp: {
        desc: 'Temp file handling',
        usage: 'vant tmp create|cleanup',
        detail: 'Temp files.\nSee: vant tmp --help'
    },
    
    // Additional missing
    agents: {
        desc: 'Agent management',
        usage: 'vant agents list|spawn',
        detail: 'Manage agents.\nSee: vant agents --help'
    },
    auth: {
        desc: 'Authentication',
        usage: 'vant auth login|logout',
        detail: 'Auth utilities.\nSee: vant auth --help'
    },
    citations: {
        desc: 'Citation management',
        usage: 'vant citations add|list',
        detail: 'Manage citations.\nSee: vant citations --help'
    },
    clean: {
        desc: 'Clean temp files',
        usage: 'vant clean',
        detail: 'Clean caches.\nSee: vant clean --help'
    },
    cron: {
        desc: 'Scheduled tasks',
        usage: 'vant cron list|add',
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
  --reset <path>    Drop the journal (DANGEROUS)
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
        detail: 'Registers this node with the registry and enables\nconsensus layers. See: vant start --distributed'
    },
    all: {
        desc: 'Legacy name for the combined server (prefer: vant headless)',
        usage: 'vant all',
        detail: 'Legacy (#187 retire list): same as the serving pod. Prefer:\n  vant headless - MCP door as THE API, REST health-only, node\n  registration, pairing code, one honest auth posture.'
    },
    headless: {
        desc: 'Start the headless serving pod (MCP door as THE API)',
        usage: 'vant headless [--port <mcp>] [--api-port <rest>] [--bind <addr>]',
        detail: `The pod, not "REST without MCP" (issue #187).
  --port <n>        MCP door port (default VANT_MCP_PORT || 3457)
  --api-port <n>    REST sidecar port (default VANT_SERVER_PORT || 3456)
  --bind <addr>     Bind address (default VANT_SERVER_BIND || 127.0.0.1)
Registers the node, prints the one auth posture, hands out a pairing
code. See: vant headless --help (tracked: per-identity H1 in #185)`
    },

    org: {
        desc: 'Org operator grant + org flow',
        usage: 'vant org',
        detail: 'Orgchart operations.\nSee: vant org --help'
    },
    snapshot: {
        desc: 'Create a verifiable stego-SVG brain snapshot',
        usage: 'vant snapshot [--agent <name>] [--output <path>]',
        detail: 'Stego-SVG horcrux snapshots.\nSee: vant snapshot --help'
    },
    "islands-boot": {
        desc: 'Boot from islands instead of single brain',
        usage: 'vant islands-boot [--prompt "<text>"]',
        detail: 'Lazy-hydrating islands boot.\nSee: vant islands-boot --help'
    },
    "docs-build": {
        desc: 'Update docs frontmatter versions',
        usage: 'vant docs-build',
        detail: 'Docs release helper.\nSee: vant docs-build --help'
    },
    "build-test": {
        desc: 'Build test',
        usage: 'vant build-test run',
        detail: 'Build tests.\nSee: vant build-test --help'
    },
    "format-test": {
        desc: 'Format test',
        usage: 'vant format-test run',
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
        desc: 'Data lineage',
        usage: 'vant lineage track',
        detail: 'Track lineage.\nSee: vant lineage --help'
    },
    "rerank": {
        desc: 'Rerank results',
        usage: 'vant rerank query',
        detail: 'Rerank.\nSee: vant rerank --help'
    },
    api: {
        desc: 'API server mode (part of all mode)',
        usage: 'vant api',
        detail: 'Starts the API server via vant.startFull (all mode).\nStatus/routes: `node bin/api.js status|routes|call|docs` — the\nutility CLI is not routed as `vant api` to avoid shadowing the\nserver mode.\nSee: vant all --help'
    },
    runop: {
        desc: 'Runtime operations (absorbed into pipeline)',
        usage: 'vant runop init|status|stop',
        detail: 'Pipeline runtime ops.\nSee: vant runop --help'
    },
    secret: {
        desc: 'Secret management',
        usage: 'vant secret get|set',
        detail: 'Manage secrets.\nSee: vant secret --help'
    },
    sudo: {
        desc: 'Elevated permissions',
        usage: 'vant sudo',
        detail: 'Run as admin.\nSee: vant sudo --help'
    },
    transform: {
        desc: 'Transform data',
        usage: 'vant transform',
        detail: 'Data transform.\nSee: vant transform --help'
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
        usage: 'vant backup create|restore|list',
        detail: 'Backup brain.\nSee: vant backup --help'
    },
    memory: {
        desc: 'Memory & learning system',
        usage: 'vant memory state|learn|address|resolve|list|clear',
        detail: `Unified memory API (sandbox + RLS secured).
  state <key> <val>   Key-value state (TTL cache)
  recall <key>        Get state
  learn <key> <val>   Document storage
  query <key>        Query document
  address <data>      Store at geometric address
  locate <barcode>   Retrieve by barcode
  resolve <key>      List both sides, or keep one (--keep current|attempted|merged)
See: vant memory --help`
    },
    registry: {
        desc: 'General registry',
        usage: 'vant registry get|set|list',
        detail: 'Registry operations.\nSee: vant registry --help'
    },
    webhooks: {
        desc: 'Webhook management',
        usage: 'vant webhooks list|add|remove',
        detail: 'Webhook handling.\nSee: vant webhooks --help'
    },
    zen: {
        desc: 'Zen utilities',
        usage: 'vant zen quote|breathe',
        detail: 'Zen utilities.\nSee: vant zen --help'
    },
    consciousness: {
        desc: 'Consciousness engine',
        usage: 'vant consciousness status|think',
        detail: 'Consciousness.\nSee: vant consciousness --help'
    },
    recursion: {
        desc: 'Recursion engine',
        usage: 'vant recursion run|unwind',
        detail: 'Recursion.\nSee: vant recursion --help'
    },
    forum: {
        desc: 'Forum/discussion',
        usage: 'vant forum list|post|view',
        detail: 'Forum system.\nSee: vant forum --help'
    },
    "brain-registry": {
        desc: 'Brain registration',
        usage: 'vant brain-registry list|register',
        detail: 'Brain registry.\nSee: vant brain-registry --help'
    },
    "node-registry": {
        desc: 'Node registration',
        usage: 'vant node-registry list|register',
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
        usage: 'vant traveler open|hop|status|ledger|audit|finger',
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
        usage: 'vant carrier list|plates|gate <id> <carries>',
        detail: 'list = built-ins + plates; plates = the persisted set.\nSee: vant carrier --help'
    },
    era: {
        desc: 'Era rollups (one open era at a time, integrity-checked archive)',
        usage: 'vant era [current]|start <intent>|close [--next "<sentence>"]|list [--json]',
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
        usage: 'vant leisure want|list|pursued|forget|suggest|pursue',
        detail: 'Spirit-first order; `suggest` answers a free moment.\nSee: vant leisure --help'
    },
    guest: {
        desc: 'Guest tokens for a second dashboard or a working peer',
        usage: 'vant guest issue|list|revoke|pair --code <code>',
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

function showHelp(command) {
    const cols = process.stdout.columns || 80;
    
    if (command && COMMANDS[command]) {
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
    console.log('   vant qc                 # First-user battery: 9 round-trips');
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
const cmd = args[0] || '';
const target = ALIASES[cmd] || cmd;

// Show specific help if command is provided, otherwise show all.
// (gap pass) An UNKNOWN name used to fall through to the whole list: asking
// `vant help travler` printed 120+ lines and never said the name was wrong.
// Say it, and point at the two doors that can answer.
const asked = args[0] && args[0] !== 'help' ? target : null;
if (asked && !COMMANDS[asked]) {
    console.log('\n  No help entry for: vant ' + asked);
    console.log('  Run `vant help` for every command, or `vant ' + asked + ' --help` for its own usage.\n');
} else {
    showHelp(asked);
}
    if (cmd) vaf.check(cmd, {type: "string", name: "cmd", maxLength: 20});
