#!/usr/bin/env node
/**
 * Vant Server Command
 * HTTP/HTTPS server with security chain
 * 
 * Usage:
 *   vant server [--port <port>] [--host <host>] [--cert <path>] [--key <path>]
 *   vant server --help
 */

const { Server } = require('../lib/server');

// Parse args
const args = process.argv.slice(2);
const options = {};

// Parse flags (--insecure explicitly opts into plaintext when binding off
// loopback; the lib/server.js listen() TLS rule handles everything else)
for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const next = args[i + 1];
    
    if (arg === '--port' || arg === '-p') {
        // (usability pass) parseInt swallowed `--port banana` into NaN and the
        // listener fell back to the default port with no error. A value that
        // is not a port is a usage error, named with its flag.
        const n = Number(next);
        if (!Number.isInteger(n) || n < 1 || n > 65535) {
            console.error(`vant server: --port needs a port number 1-65535 (got ${next === undefined ? 'no value' : JSON.stringify(next)})`);
            console.error('Run `vant server --help` for usage.');
            process.exit(2);
        }
        options.port = n;
        i++;
    } else if (arg === '--host' || arg === '-H') {
        // (leftovers) `-h` meant --host here and HELP in every sibling bin
        // (bin/mcp.js, bin/health.js, bin/vant.js), so `vant server -h` read
        // like help and silently swallowed the next argument as an address.
        // The house pattern wins: -h is help, host takes --host or -H.
        if (!next) { console.error('vant server: --host needs an address (e.g. --host 0.0.0.0)'); console.error('Run `vant server --help` for usage.'); process.exit(2); }
        options.host = next;
        i++;
    } else if (arg === '--cert' || arg === '-c') {
        if (!next) { console.error('vant server: --cert needs a certificate path'); console.error('Run `vant server --help` for usage.'); process.exit(2); }
        options.cert = next;
        i++;
    } else if (arg === '--key' || arg === '-k') {
        if (!next) { console.error('vant server: --key needs a key path'); console.error('Run `vant server --help` for usage.'); process.exit(2); }
        options.key = next;
        i++;
    } else if (arg === '--insecure' || arg === '-i') {
        options.allowInsecure = true;
    } else if (arg === '--auth' || arg === '-a') {
        options.authRequired = true;
    } else if (arg === '-h' || arg === '--help' || arg === 'help') {
        showHelp();
        process.exit(0);
    } else if (String(arg).startsWith('-')) {
        console.error('Unknown option: ' + arg);
        console.error('Usage: vant server [--port <port>] [--host <host>] [--cert <path>] [--key <path>]');
        console.error('Run `vant server --help` for usage.');
        process.exit(2);
    } else {
        console.error('Unexpected argument: ' + arg);
        console.error('Usage: vant server [options]');
        console.error('Run `vant server --help` for usage.');
        process.exit(2);
    }
}

function showHelp() {
    console.log(`
Vant Server - HTTP/HTTPS server with security chain

Usage:
  vant server [options]

Options:
  -p, --port <port>    Server port (default: 3456)
  -H, --host <host>    Bind address (default: 127.0.0.1)
  -h, --help           Show this help
  -c, --cert <path>    TLS certificate path
  -k, --key <path>    TLS key path
  -i, --insecure      Allow plaintext HTTP off loopback (explicit opt-in;
                      loopback binds allow HTTP by default)
  -a, --auth          Require API key in the x-api-key header

Environment:
  VANT_SERVER_PORT       Server port
  VANT_SERVER_BIND       Bind address
  VANT_SERVER_CERT      TLS certificate path
  VANT_SERVER_KEY       TLS key path
  VANT_SERVER_INSECURE  Allow plaintext HTTP off loopback (set to 1)
  VANT_SERVER_AUTH_REQUIRED  Require API key
  VANT_SERVER_CORS_ORIGINS   Allowed browser origins (comma-separated; default none)
  VANT_AUTH_KEY          API key for authentication
                         (VANT_API_KEY and VANT_MCP_API_KEY are deprecated aliases)

Examples:
  # Development (loopback, plaintext allowed by default)
  vant server

  # Production with TLS
  vant server --cert /path/to/cert.pem --key /path/to/key.pem

  # Remote: widen the bind (TLS strongly recommended)
  VANT_SERVER_BIND=0.0.0.0 vant server --cert cert.pem --key key.pem
  # or explicitly accept plaintext:
  VANT_SERVER_BIND=0.0.0.0 vant server --insecure

  # Remote with auth
  VANT_SERVER_AUTH_REQUIRED=1 VANT_AUTH_KEY=mykey vant server

  # Require auth with the CLI flag; clients send x-api-key
  vant server --auth

Endpoints:
  GET /health            Liveness probe (add ?deep=1 for the health report)
  GET /bridges           Lane roster (orgchart) + the shared lane/traveller contract
  GET /bridges/capabilities  The shared contract alone (lane shape, tr/1 row, permissions)
  GET /bridges/<lane>    One lane: members, roles, live state
  GET /bridges/<lane>/read   The lane's transcript
  POST /bridges/<lane>/send  Send into the lane's channel
  POST /bridges/<lane>/start Start an agent in the lane (needs canSpawn)
                         <lane> in a URL is /org/dept/team/role/agent (deepest
                         last, any prefix); the value form is org|dept|team|
                         role|agent - VAF refuses a literal | in a URL
  POST /call             Run a tool ({tool, args} or JSON-RPC tools/call)
  GET /tools             Retired (410 Gone); use the MCP door for the tool list
  GET /mcp, /islands     Status aliases for this face
`);
}

// Start server
async function main() {
    const server = new Server(options);
    
    server.on('listening', () => {
        const addr = server.address();
        console.log(`Vant server running on ${addr.host}:${addr.port}`);
    });
    
    server.on('error', (err) => {
        console.error('Server error:', err.message);
        process.exit(1);
    });
    
    // (issues #252 follow-up) A long-lived process owns the backup
    // cadence: arm the scheduler (cron schedules + the #252 active-brain
    // watchdog riding it). Idempotent; a refused arming voices itself.
    try {
        require('../lib/backup').start();
        console.log('[Backup] Cadence armed with the server (active-brain watchdog rides it).');
    } catch (e) {
        console.warn('[Backup] Cadence not armed:', e.message);
    }
    
    await server.listen();
}

main().catch(err => {
    console.error('Failed to start server:', err.message);
    process.exit(1);
});