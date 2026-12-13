#!/usr/bin/env node
/**
 * Data inventory drift pins (vant#579)
 *
 * `docs/about/data-minimization.md` states what the pod collects, stores and
 * sends. A statement about data is only worth reading if it cannot drift away
 * from the code, so this suite runs `scripts/data-inventory.js` against the
 * real page AND against deliberately damaged copies.
 *
 *   D1  the real page passes every check (10 storage rows, 9 credentials,
 *       5 destinations, 0 vendor markers on this tree)
 *   D2  a storage row whose evidence token is gone FAILS S1
 *   D3  a storage row whose owner module does not exist FAILS S1
 *   D4  an invented credential FAILS S2
 *   D5  an analytics marker in the code FAILS S3
 *   D6  a destination that the data-flow map does not list FAILS S4
 *   D7  the vendor list itself is not empty (a gutted scan must not pass S3)
 *   D8  a page without the credentials table FAILS S0
 *
 * D2-D6 are the trigger rows: they prove each check can fail. Without them a
 * check that silently stopped reading would still report PASS.
 *
 * Run: node tests/data-inventory.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { check, VENDOR_MARKERS } = require('../scripts/data-inventory.js');

const ROOT = path.resolve(__dirname, '..');
const PAGE = path.join(ROOT, 'docs', 'about', 'data-minimization.md');
const MAP = path.join(ROOT, 'docs', 'security', 'data-flow.md');

let pass = 0;
let fail = 0;
const failures = [];

function ok(name, cond, detail) {
    if (cond) { pass += 1; console.log(`  ok   ${name}`); }
    else { fail += 1; failures.push(name); console.log(`  FAIL ${name}${detail ? ' - ' + detail : ''}`); }
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-data-inv-'));

function pageWith(mutate) {
    const copy = path.join(TMP, 'page-' + Math.random().toString(36).slice(2) + '.md');
    fs.writeFileSync(copy, mutate(fs.readFileSync(PAGE, 'utf8')));
    return copy;
}

function hasFailure(result, prefix) {
    return result.failures.some((f) => f.startsWith(prefix));
}

console.log('D1: the committed page passes');
const real = check();
ok('D1.1 every check passes', real.ok, real.failures.join('; '));
ok('D1.2 10 storage rows', real.stats.storageRows === 10, String(real.stats.storageRows));
ok('D1.3 10 owner modules resolved', real.stats.owners === 10, String(real.stats.owners));
ok('D1.4 9 credentials', real.stats.credentials === 9, String(real.stats.credentials));
ok('D1.5 5 destinations', real.stats.destinations === 5, String(real.stats.destinations));
ok('D1.6 0 vendor markers', real.stats.vendors === 0, String(real.stats.vendors));

console.log('D2: a lost evidence token fails S1');
const d2 = check({
    pagePath: pageWith((md) => md.replace('| `models/private/<brain>/.audit-head.json` | The anchor that makes a cut tail visible | `lib/audit-anchor.js` | `.audit-head.json` |',
        '| `models/private/<brain>/.audit-head.json` | The anchor | `lib/audit-anchor.js` | `.no-such-anchor.json` |'))
});
ok('D2.1 S1 fails', hasFailure(d2, 'S1:'), d2.failures.join('; '));
ok('D2.2 the overall verdict is not ok', d2.ok === false);

console.log('D3: a missing owner module fails S1');
const d3 = check({
    pagePath: pageWith((md) => md.replace('| `lib/guests.js` | `.guests.json` |', '| `lib/no-such-module.js` | `.guests.json` |'))
});
ok('D3.1 S1 fails', hasFailure(d3, 'S1:'), d3.failures.join('; '));

console.log('D4: an invented credential fails S2');
const d4 = check({
    pagePath: pageWith((md) => md.replace('| `VANT_BRAIN_PASSWORD` | Encrypt a brain archive | Stays on this machine |',
        '| `VANT_BRAIN_PASSWORD` | Encrypt a brain archive | Stays on this machine |\n| `VANT_INVENTED_TOKEN` | Nothing | Nowhere |'))
});
ok('D4.1 S2 fails', hasFailure(d4, 'S2:'), d4.failures.join('; '));
ok('D4.2 the invented name is the one named', d4.failures.some((f) => f.includes('VANT_INVENTED_TOKEN')));

console.log('D5: an analytics marker in the code fails S3');
const fakeRoot = path.join(TMP, 'fake-root');
fs.mkdirSync(path.join(fakeRoot, 'lib'), { recursive: true });
fs.writeFileSync(path.join(fakeRoot, 'lib', 'tracker.js'), "'use strict';\n// posthog.capture\nmodule.exports = {};\n");
const d5 = check({ root: fakeRoot, pagePath: PAGE, mapPath: MAP });
ok('D5.1 S3 fails', hasFailure(d5, 'S3:'), d5.failures.join('; '));
ok('D5.2 the marker is named', d5.failures.some((f) => f.includes('posthog')));
ok('D5.3 the pod scan finds no such marker', !real.failures.some((f) => f.includes('posthog')));

console.log('D6: a destination missing from the data-flow map fails S4');
const d6 = check({
    pagePath: pageWith((md) => md.replace('| `services.swpc.noaa.gov` |', '| `api.invented-tracker.example` |'))
});
ok('D6.1 S4 fails', hasFailure(d6, 'S4:'), d6.failures.join('; '));
ok('D6.2 the host is named', d6.failures.some((f) => f.includes('api.invented-tracker.example')));

console.log('D7: the vendor list is not gutted');
ok('D7.1 at least 12 markers', VENDOR_MARKERS.length >= 12, String(VENDOR_MARKERS.length));
ok('D7.2 every marker is long enough to be a name, and none is the prose word "plausible"',
    VENDOR_MARKERS.every((m) => m.length >= 6) && !VENDOR_MARKERS.includes('plausible'), VENDOR_MARKERS.join(','));

console.log('D8: a page without the credentials table fails S0');
const d8 = check({
    pagePath: pageWith((md) => md.replace('| Env var | What it is for | Destination |', '| Name | What it is for | Destination |'))
});
ok('D8.1 S0 fails', hasFailure(d8, 'S0:'), d8.failures.join('; '));

try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_e) { /* temp dir */ }

console.log(`\nRESULTS: ${pass} passed, ${fail} failed`);
if (fail > 0) {
    console.error('failed: ' + failures.join(', '));
    process.exit(1);
}
