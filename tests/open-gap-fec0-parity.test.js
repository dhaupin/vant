#!/usr/bin/env node
/**
 * Pod/kit IPv6 site-local (fec0::/10) parity pins (T1117-VANT-GTJT1).
 *
 * THE GAP: the solo relay and dashboard edge refused the deprecated IPv6
 * site-local block fec0::/10, but the pod network wall (`lib/network.js`) still
 * treated it as public and the shared relay contract kit did not classify it in
 * `isPrivateIp`. The crashtest base row already moved; this pins the matching
 * pod + kit + vendored-copy refusal, the privateLan carve-out stay-closed, and
 * the out-of-range near-misses that must stay public.
 *
 * Run: node tests/open-gap-fec0-parity.test.js
 */

'use strict';

const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const network = require(path.join(ROOT, 'lib', 'network'));
const api = require(path.join(ROOT, 'lib', 'api'));
const kit = require(path.join(ROOT, 'web', 'kit', 'contracts', 'relay-contract.js'));
const dashContract = require(path.join(ROOT, 'web', 'dashboard', 'functions', 'lib', 'relay-contract.cjs'));
const soloContract = require(path.join(ROOT, 'web', 'relay', 'functions', 'lib', 'relay-contract.cjs'));

let passed = 0;
let failed = 0;
function check(name, ok, detail) {
    if (ok) {
        passed++;
        console.log('  \u2713 ' + name);
    } else {
        failed++;
        console.log('  \u2717 ' + name + (detail ? ' :: ' + detail : ''));
    }
}

const SITE_LOCAL = [
    'fec0::1',
    'fec1::1',
    'fee0::1',
    'feff::1',
    'FEC0:0:0:0:0:0:0:1',
    'fec0:0:0:0:0:0:0:1'
];
const PUBLIC_AND_NEAR = [
    '2606:4700:4700::1111',
    '2001:4860:4860::8888',
    'fd0::1',
    'fc0::1',
    'fe8::1'
];
const CT = '00'.repeat(16) + ':' + '11'.repeat(12) + ':' + '22'.repeat(16) + ':aabb';

async function main() {
    const netSlipped = SITE_LOCAL.filter((h) => network.isInternalIP(h) !== true);
    const netOver = PUBLIC_AND_NEAR.filter((h) => network.isInternalIP(h) !== false);
    check('1. lib network refuses every IPv6 site-local fec0::/10 form',
        netSlipped.length === 0, 'slipped: ' + netSlipped.join(', '));
    check('2. lib network keeps public and out-of-range forms allowed',
        netOver.length === 0, 'over-blocked: ' + netOver.join(', '));
    const lanAdmitted = SITE_LOCAL.filter((h) => network.isPrivateLanIP(h) !== false);
    check('3. privateLan carve-out never admits fec0::/10',
        lanAdmitted.length === 0, 'admitted: ' + lanAdmitted.join(', '));

    const kitSlipped = SITE_LOCAL.filter((h) => kit.isPrivateIp(h) !== true);
    const kitOver = PUBLIC_AND_NEAR.filter((h) => kit.isPrivateIp(h) !== false);
    check('4. kit relay contract isPrivateIp refuses fec0::/10',
        kitSlipped.length === 0, 'slipped: ' + kitSlipped.join(', '));
    check('5. kit relay contract keeps public and out-of-range forms allowed',
        kitOver.length === 0, 'over-blocked: ' + kitOver.join(', '));
    check('6. both vendored relay contracts carry the same site-local refusal',
        SITE_LOCAL.every((h) => dashContract.isPrivateIp(h) === true && soloContract.isPrivateIp(h) === true)
        && PUBLIC_AND_NEAR.every((h) => dashContract.isPrivateIp(h) === false && soloContract.isPrivateIp(h) === false),
        'vendored contract drift');

    const intranet = api._relayOriginPolicy('http://[fec0::1]:7717', { allowPrivate: false, intranet: true });
    check('7. pod intranet origin policy refuses site-local plain http typed before fetch',
        intranet && intranet.ok === false && intranet.code === 'E_RELAY_BAD_ORIGIN',
        JSON.stringify(intranet));

    const fetchErr = await network.fetch('https://[fec0::1]/site-local', {
        system: true, cache: false, circuit: false
    }).then(() => null, (e) => e);
    check('8. network.fetch refuses site-local at the domain wall before any dial',
        !!fetchErr && fetchErr.code === 'NETWORK_BLOCKED' && fetchErr.reason === 'domain',
        fetchErr ? JSON.stringify({ code: fetchErr.code, reason: fetchErr.reason }) : 'resolved');

    const ds = { dispatched: 0 };
    await api.relay._dispatchHop({
        body: { event: 'relay.hop', payload: { origin: 'https://[fec0::1]', path: '/site-local', ct: CT } },
        _dispatchState: ds
    });
    const reply = ds.reply;
    check('9. pod relay.hop refuses a site-local origin typed before any dial',
        reply && reply.ok === false && reply.code === 'E_RELAY_UPST'
        && reply.error === 'The hop target could not be reached.' && reply.raw === undefined,
        JSON.stringify(reply));

    console.log('\n--- RESULTS ---');
    console.log('  Passed:  ' + passed);
    console.log('  Failed:  ' + failed);
    process.exit(failed ? 1 : 0);
}

main().catch((e) => {
    console.error('SUITE ERROR: ' + (e && e.stack ? e.stack : e));
    process.exit(1);
});
