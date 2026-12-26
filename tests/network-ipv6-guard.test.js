#!/usr/bin/env node
/**
 * Pod DNS guard IPv6 truth (T1080-VANT-ZM623)
 *
 * `lib/network.js` `_embeddedIPv4()` read the last 32 bits of EVERY IPv6
 * literal as an IPv4 address. A public AAAA answer was thus judged by its low
 * hextets: httpbin.org's `2600:1f18:2da1:d400:5c03:f07e:e0be:7edd` decoded to
 * `224.190.126.221` and matched the multicast pattern, so `_ipRefused()` in
 * the DNS guard blocked the hop as an internal address. The decoder now
 * returns an embedded IPv4 only for literals that carry the v4-mapped,
 * v4-compatible, v4-translated or NAT64 prefix.
 *
 * P1/P1b/P2/P7 fail against the pre-fix `lib/network.js`; P3-P6 are controls
 * that must hold on both trees (embedded internal forms stay refused, public
 * embedded forms stay allowed, literal IPv6 and the LAN scope are unchanged).
 *
 * Run: node tests/network-ipv6-guard.test.js
 */
'use strict';

const path = require('path');
const network = require(path.join(__dirname, '..', 'lib', 'network'));

let passed = 0;
let failed = 0;

function check(id, name, ok, detail) {
    if (ok) {
        passed++;
        console.log(`  ✓ ${id} ${name}`);
    } else {
        failed++;
        console.log(`  ✗ ${id} ${name}: ${detail === undefined ? 'assertion failed' : detail}`);
    }
}

function mismatches(hosts, expected, fn, label) {
    const wrong = hosts.filter((h) => fn(h) !== expected).map((h) => `${h} -> ${fn(h)}`);
    return { ok: wrong.length === 0, detail: `${label} wrong: ${JSON.stringify(wrong)}` };
}

const HTTPBIN_AAAA = [
    '2600:1f18:2da1:d400:5c03:f07e:e0be:7edd', // e0be:7edd -> 224.190.126.221 (multicast)
    '2600:1f18:2da1:d401:3bc4:1b7d:6e3d:8acb',
    '2600:1f18:2da1:d402:54c2:29a8:4a48:2547'
];

const PUBLIC_V6_WITH_INTERNAL_TAIL = [
    '2606:4700:4700::a00:1',              // tail 10.0.0.1
    '2606:4700:4700::7f00:1',             // tail 127.0.0.1
    '2606:4700:4700::a9fe:a9fe',          // tail 169.254.169.254
    '2606:4700:4700:0:0:0:0:2',           // tail 0.0.0.2
    '2606:4700:4700:0:0:0:10.0.0.1'       // dotted tail 10.0.0.1
];

const INTERNAL_EMBEDDED = [
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '::ffff:169.254.169.254',
    '::ffff:a9fe:a9fe',
    '0:0:0:0:0:ffff:7f00:1',
    '0:0:0:0:0:ffff:127.0.0.1',
    '::127.0.0.1',
    '::7f00:1',
    '::ffff:0:127.0.0.1',
    '::ffff:0:7f00:1',
    '64:ff9b::7f00:1',
    '64:ff9b::127.0.0.1'
];

const PUBLIC_EMBEDDED = [
    '::ffff:8.8.8.8',
    '::ffff:808:808',
    '::8.8.8.8',
    '64:ff9b::808:808',
    '64:ff9b::8.8.8.8'
];

const LITERAL_INTERNAL = [
    '::1', '::', '0:0:0:0:0:0:0:0', '0:0:0:0:0:0:0:1',
    'fe80::1', 'fc01::1', 'fd12::1', 'ff02::1'
];

const LITERAL_PUBLIC = [
    '2606:4700:4700::1111',
    '2606:4700:4700:0:0:0:0:1111',
    '2001:4860:4860::8888'
];

// P1: httpbin.org's public AAAA answers are not internal and not LAN.
let m = mismatches(HTTPBIN_AAAA, false, network.isInternalIP, 'isInternalIP');
check('P1', 'httpbin.org public AAAA answers are not internal', m.ok, m.detail);
m = mismatches(HTTPBIN_AAAA, false, network.isPrivateLanIP, 'isPrivateLanIP');
check('P1b', 'httpbin.org public AAAA answers are not private LAN', m.ok, m.detail);

// P2: a public IPv6 literal whose low 32 bits spell an internal IPv4 is still
// public: only an embedding prefix makes those bits an IPv4 endpoint.
m = mismatches(PUBLIC_V6_WITH_INTERNAL_TAIL, false, network.isInternalIP, 'isInternalIP');
check('P2', 'public IPv6 with an internal-looking tail is not internal', m.ok, m.detail);
m = mismatches(PUBLIC_V6_WITH_INTERNAL_TAIL, false, network.isPrivateLanIP, 'isPrivateLanIP');
check('P2b', 'public IPv6 with an internal-looking tail is not private LAN', m.ok, m.detail);

// P3: v4-mapped, v4-compatible, v4-translated and NAT64 internal forms stay refused.
m = mismatches(INTERNAL_EMBEDDED, true, network.isInternalIP, 'isInternalIP');
check('P3', 'embedded internal IPv4 forms are still refused', m.ok, m.detail);

// P4: public IPv4 addresses embedded in those same prefixes are still allowed.
m = mismatches(PUBLIC_EMBEDDED, false, network.isInternalIP, 'isInternalIP');
check('P4', 'public embedded IPv4 forms are still allowed', m.ok, m.detail);
m = mismatches(PUBLIC_EMBEDDED, false, network.isPrivateLanIP, 'isPrivateLanIP');
check('P4b', 'public embedded IPv4 forms are not private LAN', m.ok, m.detail);

// P5: literal IPv6 coverage is unchanged.
m = mismatches(LITERAL_INTERNAL, true, network.isInternalIP, 'isInternalIP');
check('P5', 'literal internal IPv6 forms are still refused', m.ok, m.detail);
m = mismatches(LITERAL_PUBLIC, false, network.isInternalIP, 'isInternalIP');
check('P5b', 'literal public IPv6 forms are still allowed', m.ok, m.detail);

// P6: LAN scope: ::1 and embedded loopback stay LAN; link-local stays out.
const lanExpect = [
    ['::1', true],
    ['::ffff:127.0.0.1', true],
    ['64:ff9b::7f00:1', true],
    ['fe80::1', false],
    ['::ffff:169.254.169.254', false]
];
const lanWrong = lanExpect.filter(([h, want]) => network.isPrivateLanIP(h) !== want)
    .map(([h, want]) => `${h}: want ${want}, got ${network.isPrivateLanIP(h)}`);
check('P6', 'LAN scope keeps loopback and drops link-local/metadata', lanWrong.length === 0,
    'wrong: ' + JSON.stringify(lanWrong));

// P7: URL hostnames arrive bracketed; the public httpbin literal must pass there too.
const bracketed = new URL('http://[2600:1f18:2da1:d400:5c03:f07e:e0be:7edd]/').hostname;
check('P7', 'bracketed public AAAA URL hostname is not internal',
    network.isInternalIP(bracketed) === false,
    `-> ${bracketed}: ${network.isInternalIP(bracketed)}`);

console.log(`\n=== pod DNS guard IPv6 truth: ${passed} passed, ${failed} failed ===`);
process.exit(failed ? 1 : 0);
