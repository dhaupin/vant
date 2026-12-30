/**
 * Vant Node Runner
 * 
 * Runs Vant as a persistent node. Similar to crypto nodes - each instance
 * runs the same code but maintains its own brain state in GitHub.
 * 
 * All args should have both long (--arg) and short (-a) forms.
 * 
 * Usage:
 *   vant node -h|--help
 *   vant node -m|--mcp [-p|--mcp-port <port>]
 *   vant node -P|--enable-polling [-i|--poll-interval <sec>]
 * 
 * Options:
 *   -h, --help          Show this help
 *   -m, --mcp         Start with MCP server
 *   -p, --mcp-port    MCP server port (default: 3457)
 *   -P, --enable-polling   Enable background GitHub polling
 *   -i, --poll-interval    Polling interval in seconds (default: 60)
 * 
 * ⚠️  AUTO-POLLING REQUIRES EXPLICIT OPT-IN:
 *       Pass --enable-polling (or -P) with VANT_AGREE_AUTO_SYNC=true,
 *       or type "AGREE" when prompted.
 * 
 * Environment:
 *   VANT_GITHUB_REPO       - GitHub repo (default: from config)
 *   VANT_GITHUB_TOKEN     - GitHub token
 *   VANT_MCP_BIND         - MCP bind address (default: 127.0.0.1)
 *   VANT_AGREE_AUTO_SYNC  - Required for polling: set to "true" to agree
 * 
 * What it does:
 *   1. Loads the ACTIVE brain (multibrain: VANT_BRAIN env > currentBrain
 *      via getBrainPath; MODEL_PATH/VANT_BRAIN_PATH remain explicit escapes)
 *   2. Starts MCP server (optional)
 *   3. Runs loop (brain updates done manually via vant sync)
 *   4. Optional: background GitHub polling (opt-in with warnings)
 */

const fs = require('fs');

// Lazy-load sandbox
let _sandbox = null;
function _getSandbox() {
    if (!_sandbox) { try { _sandbox = require("../lib/sandbox"); } catch (e) {} }
    return _sandbox;
}
// A fresh sandbox is allow-with-warning and an explicitly locked-down one
// is enforced - the same policy lib/gate.js applies to every lib write. The
// old inline probe read the STATIC verdict (canWrite is false by default),
// so every write CLI crashed with an uncaught "Write required" on a default
// install (bin/succession.js and bin/snapshot.js already special-cased it).
function _checkRead() { require('../lib/gate').requireCapability('canRead', { scope: 'node-cli' }); }
function _checkWrite() { require('../lib/gate').requireCapability('canWrite', { scope: 'node-cli' }); }
const path = require('path');
const { spawn } = require('child_process');
const http = require('http');
const readline = require('readline');
const env = require(path.join(__dirname, '../lib/config'));
const network = require(path.join(__dirname, '../lib/network'));

// Parse CLI arguments
const args = process.argv.slice(2);

// Show help
if (args.includes('--help') || args.includes('-h') || args[0] === 'help') {
    console.log(`
Vant Node Runner

Usage: vant node [-h|--help] [-m|--mcp] [-p|--mcp-port <port>]
       vant node -P|--enable-polling [-i|--poll-interval <sec>]

Options:
  -h, --help          Show this help
  -m, --mcp         Start with MCP server
  -p, --mcp-port    MCP server port (default: 3457)
  -P, --enable-polling   Enable background GitHub polling
  -i, --poll-interval    Polling interval in seconds (default: 60)
  -v, --verbose      Verbose output

Environment:
  VANT_GITHUB_REPO       GitHub repo (default from config)
  VANT_GITHUB_TOKEN      GitHub token
  VANT_MCP_BIND          MCP bind address (default: 127.0.0.1)
  VANT_AGREE_AUTO_SYNC   Set true to agree to polling

AUTO-POLLING OPT-IN:
    Pass --enable-polling (or -P) with VANT_AGREE_AUTO_SYNC=true,
    or type "AGREE" when prompted.
`);
    process.exit(0);
}

const vaf = require("../lib/vaf");
const { env: vantEnv } = require("../lib/config");
const { rejectUnknownFlags, refuseUsage } = require('../lib/cli-args');
const NODE_USAGE = 'Usage: vant node [-h|--help] [-m|--mcp] [-p|--mcp-port <port>] [-P|--enable-polling] [-i|--poll-interval <sec>] [-v|--verbose]';
const NODE_HINT = 'Run `vant node --help` for usage.';
rejectUnknownFlags(args, ['-h', '--help', '-m', '--mcp', '-p', '--mcp-port', '-P', '--enable-polling', '-i', '--poll-interval', '-v', '--verbose'], NODE_USAGE, NODE_HINT);
// A node on a throwaway brain is a node with a throwaway identity.
try {
    require('../lib/brain').assertServiceBrain('the node runner');
} catch (e) {
    if (e && e.code === 'E_BRAIN_SCRATCH') {
        console.error(e.message);
        process.exit(3);
    }
    throw e;
}
// Validate CLI args
// Validate CLI args. vaf.check() has no 'number' type: the old calls threw
// "VantError: Unknown type: number" for EVERY -p/--mcp-port/-i value, so the
// documented port and poll-interval flags crashed the node at startup.
// Range-check the parsed integers directly.
// Parse + validate numeric options before any server or polling starts.
let mcpPort = 3457;
let pollInterval = 60;
for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const eq = arg.indexOf('=');
    const name = eq !== -1 ? arg.slice(0, eq) : arg;
    if (name === '-p' || name === '--mcp-port') {
        const raw = eq !== -1 ? arg.slice(eq + 1) : args[++i];
        if (raw === undefined || String(raw).startsWith('-')) refuseUsage('--mcp-port needs a port number 1-65535.', NODE_USAGE, NODE_HINT);
        if (!/^[0-9]+$/.test(String(raw)) || Number(raw) < 1 || Number(raw) > 65535) {
            refuseUsage('Invalid mcpPort: expected an integer 1-65535, got ' + raw, NODE_USAGE, NODE_HINT);
        }
        mcpPort = Number(raw);
    } else if (name === '-i' || name === '--poll-interval') {
        const raw = eq !== -1 ? arg.slice(eq + 1) : args[++i];
        if (raw === undefined || String(raw).startsWith('-')) refuseUsage('--poll-interval needs a number 5-3600.', NODE_USAGE, NODE_HINT);
        if (!/^[0-9]+$/.test(String(raw)) || Number(raw) < 5 || Number(raw) > 3600) {
            refuseUsage('Invalid pollInterval: expected an integer 5-3600, got ' + raw, NODE_USAGE, NODE_HINT);
        }
        pollInterval = Number(raw);
    } else if (['-m', '--mcp', '-P', '--enable-polling', '-v', '--verbose'].includes(arg)) {
        // boolean option
    } else if (String(arg).startsWith('-')) {
        refuseUsage('Unknown option: ' + arg, NODE_USAGE, NODE_HINT);
    } else {
        refuseUsage('Unexpected argument: ' + arg, NODE_USAGE, NODE_HINT);
    }
}

// Parse polling flag
const enablePollingArg = args.includes('--enable-polling') || args.includes('-P');

// Check for opt-in confirmation (MUST have BOTH)
const agreedAutoSync = env.agreeAutoSync() === 'true';

const config = {
    mcp: args.includes('--mcp') || args.includes('-m'),
    mcpPort,
    pollInterval,
    enablePollingRequested: enablePollingArg,
    enablePolling: enablePollingArg && agreedAutoSync,
    verbose: args.includes('--verbose') || args.includes('-v')
};

// Load Vant modules
const loadModule = (name) => {
    try {
        return require(`../lib/${name}`);
    } catch (e) {
        return null;
    }
};

/**
 * Vant Node class - persistent agent node
 */
class VantNode {
    constructor(options = {}) {
        this.options = {
            mcp: options.mcp || false,
            mcpPort: options.mcpPort || 3457,
            pollInterval: options.pollInterval || 60,
            enablePolling: options.enablePolling || false,
            enablePollingRequested: options.enablePollingRequested || false,
            verbose: options.verbose || false
        };
        
        this.state = 'initialized';
        this.startedAt = Date.now();
        this.githubToken = env.githubToken() || process.env.GITHUB_TOKEN;
        this.repo = env.githubRepo() || 'dhaupin/vant';
        
        this.modules = {
            brain: loadModule('brain'),
            branch: loadModule('branch'),
            brainLock: loadModule('brain-lock'),
            config: loadModule('config'),
            logger: loadModule('logger'),
            errors: loadModule('errors')
        };
        
        this.memory = {};
        this.pollTimer = null;
        this.mcpServer = null;
        this.confirmedPolling = false;
    }
    
    /**
     * Initialize node - load brain, set up modules
     */
    async init() {
        this.log('Initializing Vant Node...');
        
        // Load the ACTIVE brain (multibrain-aware since pass 74)
        this.memory = this.loadBrain();
        this.log('Brain path: ' + (this.brainPath || 'unknown'));
        
        // Start MCP server if enabled
        if (this.options.mcp) {
            await this.startMcpServer();
        }
        
        // Check if polling requested but not confirmed
        if (this.options.enablePollingRequested && !this.options.enablePolling) {
            this.log('');
            this.log('⚠️  AUTO-POLLING FLAG DETECTED BUT NOT CONFIRMED');
            this.log('⚠️  GitHub ToS Warning: Automated polling of GitHub is prohibited.');
            this.log('   See: https://docs.github.com/en/github/site-policy/github-acceptable-use-policies');
            this.log('');
            this.log('To enable auto-polling, you must:');
            this.log('  1. Set environment variable: VANT_AGREE_AUTO_SYNC=true');
            this.log('  2. Re-run with: --enable-polling');
            this.log('');
            this.log('Alternatively, type "AGREE" below to confirm you understand the risks.');
            this.log("(This check exists because git clone/fetch IS allowed, but polling is not)");
            this.log('');
            await this.promptPollingConfirmation();
        }
        
        // Check if polling is enabled (via env var + flag OR via stdin confirmation)
        // If enablePolling is true but no stdin confirmation yet, confirm now
        if (this.options.enablePolling && !this.confirmedPolling) {
            this.confirmedPolling = true;  // Auto-confirm if env var was set
        }
        
        // Start GitHub polling only if confirmed
        if (this.options.enablePolling && this.confirmedPolling) {
            this.log('');
            this.warn('⚠️  AUTO-POLLING ENABLED - This may violate GitHub ToS');
            this.warn('   Polling GitHub at regular intervals is not permitted.');
            this.warn('   Use vant sync for manual brain sync instead.');
            this.log('');
            this.startPolling();
        }
        
        this.state = 'running';
        this.log(`Vant Node running`);
        this.log(`  Repo: ${this.repo}`);
        this.log(`  Poll: ${this.options.enablePolling && this.confirmedPolling ? 'enabled (opt-in confirmed)' : 'disabled (manual only)'}`);
        this.log(`  MCP: ${this.options.mcp ? 'enabled' : 'disabled'}`);
        
        return this;
    }
    
    /**
     * Apply an answer to the polling prompt. AGREE turns polling on; any
     * other answer keeps manual sync mode.
     */
    confirmPollingAnswer(answer) {
        if (String(answer || '').trim().toUpperCase() === 'AGREE') {
            this.options.enablePolling = true;
            this.confirmedPolling = true;
            this.log('✓ Auto-polling confirmed via stdin');
            return true;
        }
        this.log('✗ Auto-polling NOT confirmed. Running in manual sync mode.');
        this.options.enablePolling = false;
        this.confirmedPolling = false;
        return false;
    }

    /**
     * Prompt for polling confirmation via stdin
     */
    async promptPollingConfirmation() {
        return new Promise((resolve) => {
            const rl = readline.createInterface({
                input: process.stdin,
                output: process.stdout
            });
            
            rl.question('Type "AGREE" to confirm auto-polling: ', (answer) => {
                rl.close();
                this.confirmPollingAnswer(answer);
                resolve();
            });
        });
    }
    
    /**
     * Load brain from user's template (MODEL_PATH) or fallback
     */
    loadBrain() {
        // (pass 74, multibrain census) Resolve the ACTIVE brain through the
        // brain module - getBrainPath() honors VANT_BRAIN env > currentBrain
        // (the same resolver state-store uses) - instead of a flat
        // models/private scan that read the ROOT dir and missed every
        // multibrain install. MODEL_PATH / VANT_BRAIN_PATH remain explicit
        // escapes; the flat path stays as last-resort fallback.
        let modelPath = process.env.MODEL_PATH || process.env.VANT_BRAIN_PATH || null;
        if (!modelPath) {
            try {
                modelPath = require('../lib/brain').getBrainPath();
            } catch (e) {
                modelPath = 'models/private';
            }
        }
        this.brainPath = modelPath;
        const brain = Object.create(null);
        
        if (!fs.existsSync(modelPath)) {
            this.warn('Brain not found at ' + modelPath);
            return brain;
        }
        
        const files = fs.readdirSync(modelPath).filter(f => {
            const ext = path.extname(f).toLowerCase();
            return ['.md', '.txt', '.json', '.yaml', '.yml'].includes(ext);
        });
        
        for (const file of files) {
            const filePath = path.join(modelPath, file);
            const ext = path.extname(file).toLowerCase();
            const name = path.basename(file, ext);
            let content = fs.readFileSync(filePath, 'utf8');
            
            if (ext === '.json') {
                try {
                    content = JSON.parse(content);
                } catch (e) {
                    // Keep as string if parse fails
                }
            } else if (ext === '.yaml' || ext === '.yml') {
                try {
                    const yaml = require('yaml');
                    content = yaml.parse(content);
                } catch (e) {
                    // Keep as string if parse fails
                }
            }
            
            brain[name] = content;
        }
        
        this.log(`Loaded brain: ${files.length} files`);
        return brain;
    }
    
    /**
     * Save brain to agent's private path ( MODEL_PATH for user overrides)
     */
    saveBrain(memory) {
        // Agent's active brain path (pass 74: same resolution as loadBrain -
        // the write side matches the read side, VANT_BRAIN aware)
        const modelPath = this.brainPath
            || process.env.MODEL_PATH || process.env.VANT_BRAIN_PATH || null
            || (() => { try { return require('../lib/brain').getBrainPath(); } catch (e) { return 'models/private'; } })();
        
        for (const [name, content] of Object.entries(memory)) {
            // (R-6/O-9) name becomes a path segment — validate (the
            // models/private/undefined artifact likely came from a path like this)
            if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(String(name))) {
                this.warn(`Skipping brain file with invalid name: ${String(name).slice(0, 40)}`);
                continue;
            }
            const filePath = path.join(modelPath, `${name}.md`);
            _checkWrite();
            // (T1033) a brain note is MEMORY: a kill mid-write truncates it
            require('../lib/primitives').atomicWriteFile(filePath, content);
        }
        
        this.log(`Saved brain: ${Object.keys(memory).length} files`);
    }
    
    /**
     * Start MCP server for tool access
     */
    async startMcpServer() {
        const mcpPath = path.join(__dirname, 'mcp.js');
        
        if (!fs.existsSync(mcpPath)) {
            this.warn('MCP server not found');
            return;
        }
        
        // Fork MCP server as child process
        this.mcpServer = spawn('node', [mcpPath], {
            env: {
                ...process.env,
                VANT_MCP_PORT: String(this.options.mcpPort)
            },
            stdio: ['ignore', 'pipe', 'pipe']
        });
        
        this.mcpServer.stdout.on('data', (data) => {
            this.log(`[MCP] ${data.toString().trim()}`);
        });
        
        this.mcpServer.stderr.on('data', (data) => {
            this.error(`[MCP] ${data.toString().trim()}`);
        });
        
        this.log(`MCP server started on port ${this.options.mcpPort}`);
    }
    
    /**
     * Start polling GitHub for changes
     */
    startPolling() {
        this.log(`Starting GitHub polling (every ${this.options.pollInterval}s)`);
        
        this.pollTimer = setInterval(async () => {
            try {
                await this.pollGithub();
            } catch (e) {
                this.error(`Poll error: ${e.message}`);
            }
        }, this.options.pollInterval * 1000);
    }
    
    /**
     * Poll GitHub for changes
     */
    async pollGithub() {
        if (!this.githubToken) {
            this.warn('No GitHub token - skipping sync');
            return;
        }
        
        // Simplified: just log that we'd check for changes
        // In production: use GitHub API to check for new commits
        this.log('Polling GitHub...');
        
        // Could add:
        // - Check last commit SHA
        // - If changed: pull new brain
        // - If local changes: push to GitHub
    }
    
    /**
     * Sync with GitHub
     */
    async sync(direction = 'both') {
        this.log(`Syncing with GitHub (${direction})...`);
        
        // In production: use lib/sync.js
        // - pull: git fetch && git merge
        // - push: git add && git commit && git push
    }
    
    /**
     * Get node status
     */
    getStatus() {
        return {
            state: this.state,
            startedAt: this.startedAt,
            uptime: Date.now() - this.startedAt,
            options: this.options,
            repo: this.repo,
            memoryFiles: Object.keys(this.memory).length,
            mcp: this.options.mcp ? 'running' : 'disabled'
        };
    }
    
    /**
     * Stop node gracefully
     */
    async stop() {
        this.log('Stopping Vant Node...');
        
        this.state = 'stopping';
        
        if (this.pollTimer) {
            clearInterval(this.pollTimer);
        }
        
        if (this.mcpServer) {
            this.mcpServer.kill();
        }
        
        this.state = 'stopped';
        this.log('Vant Node stopped');
    }
    
    // Logging
    log(msg) {
        const prefix = '[Vant Node]';
        console.log(`${prefix} ${msg}`);
    }
    
    warn(msg) {
        const prefix = '[Vant Node]';
        console.warn(`${prefix} WARN: ${msg}`);
    }
    
    error(msg) {
        const prefix = '[Vant Node]';
        console.error(`${prefix} ERROR: ${msg}`);
    }
}

// CLI entry point
if (require.main === module) {
    _checkRead();
    const node = new VantNode(config);
    
    node.init().then(() => {
        // (round 18) init() only sets state='running' and prints. With no MCP
        // server and no confirmed polling there is no socket or interval
        // holding the event loop, so this printed "Vant Node is running."
        // and exited 0 in ~70 ms: nothing was serving anything.
        const opts = node.options || {};
        const serving = opts.mcp === true || (opts.enablePolling === true && node.confirmedPolling === true);
        if (!serving) {
            console.error('\u2717 nothing to serve: start with --mcp (or the opt-in polling mode). No node stayed running.');
            process.exit(1);
        }
        console.log('');
        console.log('Vant Node is running. Press Ctrl+C to stop.');
        
        // Handle shutdown
        process.on('SIGINT', async () => {
            console.log('');
            await node.stop();
            process.exit(0);
        });
        
        process.on('SIGTERM', async () => {
            await node.stop();
            process.exit(0);
        });
    }).catch(e => {
        console.error('Failed to start node:', e.message);
        process.exit(1);
    });
}

module.exports = { VantNode };