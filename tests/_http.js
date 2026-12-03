'use strict';
/**
 * Address a test server by the socket it opened, never by a name.
 *
 * `fetch('http://localhost:PORT')` depends on the resolver order: a runner whose
 * `localhost` resolves to `::1` first gets ECONNREFUSED from a server bound to
 * IPv4 loopback, and undici reports it as the unhelpful "fetch failed" in ~1ms.
 * The test then looks flaky for a reason that has nothing to do with the code
 * under test. `server.address()` is the fact; use it.
 */

// Resolves with the bound address once the socket is listening (or immediately
// when it already is). Rejects on a bind error so the caller can skip cleanly.
function listening(server) {
    return new Promise((resolve, reject) => {
        if (server.listening) return resolve(server.address());
        server.once('listening', () => resolve(server.address()));
        server.once('error', reject);
    });
}

// http://<host>:<port><path>, from a server.address() result. A wildcard bind
// (0.0.0.0 / ::) is reached over IPv4 loopback; an IPv6 literal keeps brackets.
function url(addr, pathname = '/') {
    const raw = (addr && addr.address) || '';
    const host = !raw || raw === '0.0.0.0' || raw === '::' ? '127.0.0.1' : raw;
    const literal = host.includes(':') ? `[${host}]` : host;
    return `http://${literal}:${addr.port}${pathname}`;
}

module.exports = { listening, url };
