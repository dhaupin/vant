#!/usr/bin/env node
/**
 * Vant Cache CLI - Cache and compression operations
 *
 * (pass 189) FIXED. The 0.8.6 T13b removal of the `defaultCache` singleton
 * left `require('../lib/cache')` exporting ONLY the Cache class — the old
 * `cache.get/set/clear` module-level calls were all "not a function"
 * crashes in disguise (get/set worked pre-0.8.6 only). Every verb now
 * constructs one `new Cache()` per process and calls the real methods;
 * `stats` reads the real stats() surface.
 *
 * NOTE: per-process instance — a value set in this run dies with it. For
 * cross-call persistence use a store, not a cache.
 *
 * Usage:
 *   vant cache get <key>          Get cache value
 *   vant cache set <key> <val>    Set cache value
 *   vant cache clear              Clear cache
 *   vant cache stats              Show cache statistics
 *   vant cache compress <str>     Compress string (gzip→base64)
 *   vant cache decompress <b64>   Decompress base64→string
 */

const args = process.argv.slice(2);
const subcmd = args[0] || 'stats';

function usage(msg, line) {
    if (msg) console.error(msg);
    if (line) console.error(line);
    process.exit(2);
}

if (subcmd === '-h' || subcmd === '--help' || subcmd === 'help' || args.includes('-h') || args.includes('--help')) {
    console.log(`
Vant Cache CLI - Cache and compression

Usage:
  vant cache get <key>          Get cache value
  vant cache set <key> <val>    Set cache value
  vant cache clear              Clear all cache
  vant cache stats              Show cache statistics
  vant cache compress <str>     Compress string (gzip->base64)
  vant cache decompress <b64>   Decompress base64 -> string

Per-process instance: a value set here dies with the process.
`);
    process.exit(0);
}

/** A token that starts with `-` is a flag, never a value (T1050). */
function refuseFlags(tokens, line) {
    const bad = tokens.find((a) => String(a).startsWith('-'));
    if (bad !== undefined) usage('Unknown option: ' + bad, line);
}

if (String(subcmd).startsWith('-')) {
    usage('Unknown option: ' + subcmd, 'Usage: vant cache <command>');
}

let cache;
try {
    const { Cache } = require('../lib/cache');
    cache = new Cache();
} catch (e) {
    console.error('Cache module not available: ' + e.message);
    process.exit(1);
}

function run() {
    if (subcmd === 'get') {
        const rest = args.slice(1);
        const line = 'Usage: vant cache get <key>';
        refuseFlags(rest, line);
        if (rest.length !== 1 || !rest[0]) usage(line);
        const val = cache.get(rest[0]);
        console.log(val === undefined || val === null ? '(not found)' : JSON.stringify(val));
    } else if (subcmd === 'set') {
        const rest = args.slice(1);
        const line = 'Usage: vant cache set <key> <val>';
        refuseFlags(rest, line);
        if (rest.length < 2 || !rest[0] || !rest.slice(1).join(' ')) usage(line);
        const key = rest[0];
        const val = rest.slice(1).join(' ');
        cache.set(key, val);
        console.log('Set:', key);
    } else if (subcmd === 'clear' || subcmd === 'reset') {
        const rest = args.slice(1);
        const line = 'Usage: vant cache clear';
        refuseFlags(rest, line);
        if (rest.length > 0) usage('Unexpected argument: ' + rest[0], line);
        cache.clear();
        console.log('Cache cleared');
    } else if (subcmd === 'stats' || subcmd === 'status') {
        const rest = args.slice(1);
        const line = 'Usage: vant cache stats';
        refuseFlags(rest, line);
        if (rest.length > 0) usage('Unexpected argument: ' + rest[0], line);
        const s = cache.stats();
        // (round-25) hitRate is real now (it used to be hardcoded 0): say what
        // the number measures so it is not read as a lifetime figure.
        console.log('Cache stats (this process; hitRate = hits / (hits + misses) since boot):');
        console.log(JSON.stringify(s, null, 2));
    } else if (subcmd === 'compress') {
        const rest = args.slice(1);
        const line = 'Usage: vant cache compress <str>';
        refuseFlags(rest, line);
        const str = rest.join(' ');
        if (!str) usage(line);
        // compress() returns a gzip Buffer — base64 it so the CLI round-trips
        // through a printable wire (and so decompress can consume the print).
        console.log(cache.compress(str).toString('base64'));
    } else if (subcmd === 'decompress') {
        const rest = args.slice(1);
        const line = 'Usage: vant cache decompress <b64>';
        refuseFlags(rest, line);
        if (rest.length !== 1 || !rest[0]) usage(line);
        // Decompress() expects the raw gzip Buffer — decode the base64 back.
        // A malformed payload is a usage refusal, never an uncaught zlib stack.
        let decompressed;
        try {
            decompressed = cache.decompress(Buffer.from(rest[0], 'base64'));
        } catch (e) {
            usage('Invalid compressed data: ' + ((e && e.message) || String(e)), line);
        }
        console.log(decompressed.toString('utf8'));
    } else {
        console.log('Usage: vant cache <command>');
        console.log('Commands: get | set | clear | stats | compress | decompress');
        process.exit(2);
    }
}

run();
