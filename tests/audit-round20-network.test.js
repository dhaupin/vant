#!/usr/bin/env node
/**
 * Audit round 20 — network pins.
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/audit-round20-network.test.js
 *
 *   R20-N1  the cloud-metadata class was only half covered: 169.254 was
 *           refused, 100.100.100.200 (Alibaba ECS) and 192.0.0.192 (Oracle
 *           Classic) sailed the wall (and their v4-mapped forms with them)
 *   R20-N1b the domain verdict agreed with that hole
 *   R20-N2  one `skipDomainCheck` call pooled a socket the next WALLED call to
 *           the same host:port reused with no lookup and no refusal
 *   R20-N3  `circuit: true` never tripped (unkeyed execute) and
 *           getCircuitStatus() answered a phantom `providers[undefined]`
 *   R20-N4  a same-origin 303 replayed the method AND the body
 *
 * No DNS egress and no internet: every request is loopback except the one
 * refused-before-dial metadata probe.
 */

const fs = require('fs');
const path = require('path');
const http = require('http');

const ROOT = path.resolve(__dirname, '..');
const SCRATCH = path.join(ROOT, 'tmp', 'agent-round20-network');

const net = require(path.join(ROOT, 'lib', 'network.js'));

let passed = 0, failed = 0;
const failures = [];

async function check(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        failures.push(name + ': ' + (e && e.message ? e.message : e));
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e));
    }
}

function assert(cond, msg) { if (!cond) throw new Error(msg); }
function rmrf(p) { try { fs.rmSync(p, { recursive: true, force: true }); } catch (e) { /* absent */ } }
function fresh(name) {
    const d = path.join(SCRATCH, name);
    rmrf(d);
    fs.mkdirSync(d, { recursive: true });
    return d;
}

function listen(handler) {
    return new Promise((resolve, reject) => {
        const srv = http.createServer(handler);
        srv.on('error', reject);
        srv.listen(0, '127.0.0.1', () => resolve(srv));
    });
}
function close(srv) {
    return new Promise((resolve) => { try { srv.close(() => resolve()); } catch (e) { resolve(); } });
}
function settle(promise) { return promise.then(() => null, (e) => e); }

async function main() {
    const ORIGINAL_CWD = process.cwd();
    fresh('root');
    // The breaker writes `.circuit-network.json` beside its basePath; pinning
    // cwd at a scratch dir keeps the repo's own state file untouched.
    process.chdir(path.join(SCRATCH, 'root'));

    try {
        // ------------------------------------------------------------ R20-N1

        await check('R20-N1: the cloud-metadata hosts are internal, and only those', () => {
            assert(net.isInternalIP('100.100.100.200'), 'Alibaba ECS metadata 100.100.100.200 is not internal');
            assert(net.isInternalIP('192.0.0.192'), 'Oracle Classic metadata 192.0.0.192 is not internal');
            assert(net.isInternalIP('::ffff:100.100.100.200'),
                'the v4-mapped Alibaba address is not internal');
            assert(net.isInternalIP('[::ffff:192.0.0.192]'),
                'the bracketed v4-mapped Oracle address is not internal');
            assert(!net.isPrivateLanIP('100.100.100.200'), 'Alibaba metadata counted as private LAN');
            assert(!net.isPrivateLanIP('192.0.0.192'), 'Oracle metadata counted as private LAN');
            // Content controls: the fix names the two hosts, it does not close
            // the whole /10 (Tailscale lives there) or the whole /24.
            assert(!net.isInternalIP('100.64.0.1'), '100.64.0.1 (Tailscale) must stay reachable');
            assert(!net.isInternalIP('100.100.100.201'), 'only the exact metadata host may be refused');
            assert(!net.isInternalIP('192.0.0.193'), 'only the exact metadata host may be refused');
            assert(!net.isInternalIP('8.8.8.8'), 'a public address became internal');
        });

        await check('R20-N1b: the domain verdict refuses a metadata URL', async () => {
            const before = net.getAllowedDomains();
            net.setAllowedDomains([]);
            try {
                assert(net.isDomainAllowed('http://100.100.100.200/') === false,
                    'isDomainAllowed accepted the Alibaba metadata host');
                assert(net.isDomainAllowed('http://192.0.0.192/') === false,
                    'isDomainAllowed accepted the Oracle metadata host');
                // And the fetch wall answers before dialling: a refusal, not a
                // timeout from a socket that went out.
                // `system` opts out of the per-call capability gate only (the
                // default sandbox has canNetwork false); the SSRF wall is what
                // this pin grades.
                const err = await settle(net.fetch('http://100.100.100.200/', {
                    cache: false, circuit: false, timeout: 1500, system: true
                }));
                assert(err, 'the fetch to a metadata host resolved');
                assert(err.code === 'NETWORK_BLOCKED' && err.reason === 'domain',
                    'refusal is ' + err.code + '/' + err.reason + ': ' + err.message);
            } finally {
                net.setAllowedDomains(before);
            }
        });

        // ------------------------------------------------------------ R20-N2

        await check('R20-N2: an unvetted request does not launder the guarded pool', async () => {
            const srv = await listen((req, res) => { res.writeHead(200); res.end('LAN-SECRET'); });
            const port = srv.address().port;
            // `localhost` passes the domain check (it is a name, not an IP) and
            // is caught only by the per-connection lookup guard — the exact
            // shape a pooled socket skips.
            const url = 'http://localhost:' + port + '/secret';
            try {
                const escaped = await net.fetch(url, {
                    skipDomainCheck: true, cache: false, circuit: false, timeout: 4000, system: true
                });
                assert(escaped === 'LAN-SECRET', 'precondition: the escaped fetch did not reach the loopback server');

                const err = await settle(net.fetch(url, {
                    cache: false, circuit: false, timeout: 4000, system: true
                }));
                assert(err, 'the walled fetch reused the pooled socket and returned the internal body');
                assert(err.code === 'NETWORK_BLOCKED',
                    'refusal is ' + err.code + '/' + err.reason + ': ' + err.message);
            } finally {
                await close(srv);
            }
        });

        // ------------------------------------------------------------ R20-N3

        await check('R20-N3: circuit:true trips, and the status names the origin', async () => {
            const srv = await listen((req, res) => { res.writeHead(200); res.end('x'); });
            const port = srv.address().port;
            await close(srv); // the port is now closed for business

            const origin = 'http://127.0.0.1:' + port;
            const url = origin + '/dead';
            // skipDomainCheck: the wall refusal is a pre-dial verdict and must
            // not count against a peer; these calls must reach the transport.
            const opts = { skipDomainCheck: true, cache: false, timeout: 2000, system: true };
            const threshold = Number(net.CONFIG.CIRCUIT_THRESHOLD) || 3;

            for (let i = 0; i < threshold; i++) {
                const err = await settle(net.fetch(url, opts));
                assert(err, 'trip ' + (i + 1) + ' succeeded against a closed port');
                assert(err.code !== 'NETWORK_CIRCUIT_OPEN',
                    'the circuit refused trip ' + (i + 1) + ' of ' + threshold + ' (threshold not honoured)');
            }

            const open = await settle(net.fetch(url, opts));
            assert(open, 'the call after ' + threshold + ' failures resolved');
            assert(open.code === 'NETWORK_CIRCUIT_OPEN',
                'the call after ' + threshold + ' failures answered ' + open.code +
                ' (circuit:true never tripped): ' + open.message);

            const keyed = net.getCircuitStatus(origin);
            assert(keyed && keyed.state && keyed.state.open === true,
                'getCircuitStatus(origin).state.open is ' + JSON.stringify(keyed && keyed.state));
            const all = net.getCircuitStatus();
            assert(all && all.state && all.state[origin],
                'getCircuitStatus() answered no state for ' + origin + ': ' + JSON.stringify(all && all.state));
        });

        // ------------------------------------------------------------ R20-N4

        await check('R20-N4: a same-origin 303 downgrades to GET and drops the body', async () => {
            const seen = [];
            const srv = await listen((req, res) => {
                let body = '';
                req.on('data', (c) => { body += c; });
                req.on('end', () => {
                    seen.push(req.method + ' ' + req.url + ' body=' + body);
                    if (req.url === '/a') {
                        res.writeHead(303, { Location: '/b' });
                        res.end('see /b');
                        return;
                    }
                    res.writeHead(200);
                    res.end('ok');
                });
            });
            const port = srv.address().port;
            const before = net.getAllowedDomains();
            net.setAllowedDomains(['127.0.0.1']);
            try {
                const out = await net.fetch('http://127.0.0.1:' + port + '/a', {
                    method: 'POST',
                    body: 'PAYLOAD',
                    headers: { 'Content-Type': 'text/plain', 'Content-Length': '7' },
                    cache: false,
                    circuit: false,
                    timeout: 4000,
                    system: true
                });
                assert(out === 'ok', 'redirect result is ' + JSON.stringify(out));
            } finally {
                net.setAllowedDomains(before);
                await close(srv);
            }
            assert(seen.length === 2, 'expected 2 server hits, saw ' + seen.length + ': ' + JSON.stringify(seen));
            const hop = seen[1];
            assert(hop.startsWith('GET /b'), 'the hop replayed the method: ' + JSON.stringify(hop));
            assert(hop.endsWith('body='), 'the hop replayed the body: ' + JSON.stringify(hop));
        });
    } finally {
        process.chdir(ORIGINAL_CWD);
    }

    console.log('\n=== audit round 20 network: ' + passed + ' passed, ' + failed + ' failed ===');
    if (failed) {
        for (const f of failures) console.log('  - ' + f);
        process.exit(1);
    }
}

main().catch(e => {
    console.error('audit round 20 network crashed: ' + (e && e.stack ? e.stack : e));
    process.exit(1);
});
