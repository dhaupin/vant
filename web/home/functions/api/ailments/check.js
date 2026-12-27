/**
* functions/api/ailments/check.js (vant-home)
* ===========================================
* The agent door for the /ailments checker (vant#260). GET ?q=<paste>,
* or POST { q } as application/json. Runs the SAME pure matcher module
* the page island runs - one truth, two doors, zero bindings:
*
* - no D1, no secrets, no fetch: this is a CPU-only edge function over a
*   static registry, so there is nothing for a hostile client to hammer
*   beyond the paste-size cap below (STATUS-style throttling is not
*   needed - no database, no network probes);
* - the paste is capped (MAX_PASTE_CHARS, 64k) so a giant body can never
*   burn edge CPU; the cap is private-to-shipped-value safe because the
*   limit is a public constant, not an env var;
* - every answer says which registry version produced it, so an agent
*   pasting the receipt weeks later can re-run against the same index.
*
* The answer is JSON: matched rows (severity-ranked) + same receipt text
* the page's copy button produces, from src/ailments/receipt.js.
* Error contract: 400 with a one-line error + fix field, mirroring the
* honest-error posture of the status doors (no prose soup, no echo of
* internals).
*
* The matcher/receipt/registry ride vendored byte-copies at
* functions/_lib/ailments/ (wave 19.6): the Pages Functions bundle only
* chases imports inside functions/, so a src/-reaching import dies at
* the edge build with "Could not resolve". The copies stay locked to
* src/ailments byte-for-byte by test/ailments-vendor-lockstep.test.mjs -
* src/ailments is the single source of truth; touch one side, touch
* both.
* Docs: web/home/docs/ailments-api.md.
*/
import { checkAilments, maxPasteChars, registrySummary } from '../../_lib/ailments/matcher.js'
import { renderReceipt } from '../../_lib/ailments/receipt.js'
import { readJsonCapped } from '../../_lib/request-body.js'

// The paste cap is 64k characters; 512 KiB fits even a fully JSON-escaped
// 64k paste while still bounding the body stream before JSON.parse.
const MAX_POST_BYTES = 512 * 1024

function json(status, payload, extraHeaders = {}) {
return new Response(JSON.stringify(payload) + '\n', {
status,
headers: {
'content-type': 'application/json; charset=utf-8',
'x-content-type-options': 'nosniff',
'referrer-policy': 'no-referrer',
'cache-control': 'no-store',
...extraHeaders,
},
})
}

const MISSING =
'No paste to check. GET /api/ailments/check?q=<CLI output> or POST { q } with the paste from any vant command.'

function checkPaste(q) {
const summary = registrySummary()
const cap = maxPasteChars()
if (typeof q !== 'string' || q.trim().length === 0) {
return json(400, { ok: false, error: MISSING, fix: 'Set the q query parameter (or POST { q } as JSON) and retry.' })
}
let text = q
let truncated = false
if (text.length > cap) {
text = text.slice(0, cap)
truncated = true
}
const rows = checkAilments(text)
const receipt = renderReceipt(text.length, rows, summary)
return json(200, {
ok: true,
registryVersion: summary.registryVersion,
knownRows: summary.rows,
matched: rows.length,
truncated,
severityOrder: summary.severityOrder,
rows,
receipt,
})
}

export async function onRequestGet(context) {
try {
const url = new URL(context.request.url)
return checkPaste(url.searchParams.get('q') || '')
} catch (e) {
console.log('[ailments/check GET]', e && e.message)
return json(500, { ok: false, error: 'Ailment check unavailable; check the Workers logs.' })
}
}

export async function onRequestPost(context) {
try {
const type = (context.request.headers.get('content-type') || '').toLowerCase()
if (!type.includes('application/json')) {
return json(400, {
ok: false,
error: 'POST body must be JSON: { "q": "<CLI output>" }.',
fix: 'Send application/json with a q string field, or use GET ?q= for small pastes.',
})
}
const read = await readJsonCapped(context.request, MAX_POST_BYTES)
if (!read.ok) {
return json(413, {
ok: false,
error: `POST body is larger than ${MAX_POST_BYTES} bytes.`,
fix: `Send a smaller paste; the checker uses the first ${maxPasteChars()} characters.`,
})
}
const body = read.value
const q = body && typeof body.q === 'string' ? body.q : ''
return checkPaste(q)
} catch (e) {
console.log('[ailments/check POST]', e && e.message)
return json(500, { ok: false, error: 'Ailment check unavailable; check the Workers logs.' })
}
}

// Without a dispatcher, an unsupported method falls through to the static
// asset and answers HTML instead of a typed routing error.
export function onRequest(context) {
const method = context.request.method
if (method === 'GET') return onRequestGet(context)
if (method === 'POST') return onRequestPost(context)
return json(405, { ok: false, error: 'E_METHOD_NOT_ALLOWED', allow: 'GET, POST' }, { Allow: 'GET, POST' })
}
