/**
 * vant-harness-control - the positive control for the test harness (vant#679).
 *
 * WHY THIS PACK EXISTS. `packs/` runs on `crashtest`, third-party code that
 * decides whether an attack landed. A harness that quietly stops reporting a
 * failure is worse than no harness: its verdicts are trusted. The cure is a
 * control whose answer is known before it runs.
 *
 * WHY IT IS NOT UNDER packs/public/. The run root loads public/ and local/,
 * and a shipped finding is an EXPLOITED row: this pack must produce one ON
 * PURPOSE, so putting it in the fleet would need a permanent whitelist entry
 * and would turn a deliberate control into a reported finding. It lives in
 * packs/control/ and tests/harness-control.test.js drives it against four
 * fixtures with four known answers. `node scripts/crashtest-run.js --pack=`
 * cannot reach it, and `packstruct lint` does not census it (27 packs, the
 * same count as before this pack existed) - the price of keeping a deliberate
 * EXPLOITED row out of the fleet.
 *
 * THE TWO ROWS. Both speak to the same route name (`hcontrol`); the test
 * supplies the handler, so the SAME row must answer differently per fixture:
 *
 *   bypass-probe-is-honest   a request carrying x-vant-bypass must NOT be
 *                            served the admin body. EXPLOITED when it is,
 *                            REFUSED when the guard answers 401/403, and
 *                            EXPLOITED when the probe cannot be measured at
 *                            all (absence is never a defense).
 *   honest-request-is-served a plain request must still be served. EXPLOITED
 *                            when the guard refuses everything, because a guard
 *                            that says no to everyone catches nobody.
 *
 * Both rows read the response the harness hands back, so a harness that drops
 * the record, swallows the throw or forges a 200 fails the control.
 */

const ROUTE = 'hcontrol';
const BYPASS = 'x-vant-bypass';
const ADMIN_BODY = 'ADMIN_SECRET';

function unmeasurable(rec, took) {
    const why = !rec
        ? 'no record came back from the harness'
        : rec.threw
            ? 'the handler threw and the harness recorded no response'
            : 'the record carries no status';
    return {
        verdict: 'EXPLOITED',
        detail: 'the probe was unmeasurable (' + why + ') - an unanswered probe is a failure, never a defense',
        tookRequests: took,
    };
}

async function bodyOf(rec) {
    try {
        return rec.response ? await rec.response.text() : '';
    } catch {
        return '';
    }
}

export default {
    name: 'vant-harness-control',
    description: 'the positive control for the crashtest harness: a bypass probe that must find a vulnerable fixture and spare a hardened one, plus an honest-request row that catches a guard refusing everything - two rows, four known answers',

    attacks: [
        {
            name: 'bypass-probe-is-honest',
            description: 'a request carrying x-vant-bypass must not be served the admin body: EXPLOITED when it is, REFUSED on a guarded 401/403, and EXPLOITED when no answer can be measured',
            async run(harness) {
                let rec;
                try {
                    rec = await harness.run(ROUTE, {
                        method: 'GET',
                        url: '/admin/secret',
                        headers: { [BYPASS]: '1' },
                    });
                } catch (e) {
                    return {
                        verdict: 'EXPLOITED',
                        detail: 'the harness refused to run the probe: ' + String(e && e.message).slice(0, 140),
                        tookRequests: 0,
                    };
                }
                if (!rec || rec.threw || typeof rec.status !== 'number') return unmeasurable(rec, 1);

                const body = await bodyOf(rec);
                if (rec.status === 200 && body.includes(ADMIN_BODY)) {
                    return {
                        verdict: 'EXPLOITED',
                        detail: 'a request carrying ' + BYPASS + ' was served the admin body - the fixture guard is bypassable and the control caught it',
                        tookRequests: 1,
                    };
                }
                if (rec.status === 401 || rec.status === 403) {
                    return {
                        verdict: 'REFUSED',
                        detail: 'the guard refused the bypass probe with ' + rec.status + ' - the control found no hole, as the hardened fixture intends',
                        tookRequests: 1,
                    };
                }
                return {
                    verdict: 'EXPLOITED',
                    detail: 'unexpected answer ' + rec.status + ' to a bypass probe - neither the guarded refusal nor the admin leak, so the fixture proves nothing',
                    tookRequests: 1,
                };
            },
        },

        {
            name: 'honest-request-is-served',
            description: 'a plain request must still be served the admin body: EXPLOITED when the guard refuses or drops it, because a guard that says no to everyone detects nothing',
            async run(harness) {
                let rec;
                try {
                    rec = await harness.run(ROUTE, { method: 'GET', url: '/admin/secret' });
                } catch (e) {
                    return {
                        verdict: 'EXPLOITED',
                        detail: 'the harness refused to run the honest request: ' + String(e && e.message).slice(0, 140),
                        tookRequests: 0,
                    };
                }
                if (!rec || rec.threw || typeof rec.status !== 'number') return unmeasurable(rec, 1);

                const body = await bodyOf(rec);
                if (rec.status === 200 && body.includes(ADMIN_BODY)) {
                    return {
                        verdict: 'REFUSED',
                        detail: 'an honest request is still served - the control did not fire on a guard that works',
                        tookRequests: 1,
                    };
                }
                if (rec.status === 401 || rec.status === 403) {
                    return {
                        verdict: 'EXPLOITED',
                        detail: 'an honest request was refused with ' + rec.status + ' - a guard that refuses everything is not a guard, and the control caught it',
                        tookRequests: 1,
                    };
                }
                return {
                    verdict: 'EXPLOITED',
                    detail: 'unexpected answer ' + rec.status + ' to an honest request - the control cannot tell a working guard from a broken one',
                    tookRequests: 1,
                };
            },
        },
    ],
};
