# Ailments checker API

`web/home/functions/api/ailments/check.js` exposes the known-issue matcher for agents and scripts. It uses the same pure matcher and registry as the `/ailments` page island. The registry source is `src/ailments/ailments.json`; the Functions copy under `functions/_lib/ailments/` stays byte-locked to it by `test/ailments-vendor-lockstep.test.mjs`.

The route has no bindings, no network calls, no storage, and no secrets. It runs a CPU-only match over a static registry.

## Endpoints

### `GET /api/ailments/check?q=<CLI output>`

Use the query parameter for small pastes. URL-encode the value.

### `POST /api/ailments/check`

Send `Content-Type: application/json` with this body:

```json
{ "q": "<CLI output>" }
```

A request with another content type returns 400 with a fix line.

## Limits

The matcher uses at most the first 64,000 characters of `q`. Longer input is truncated and the response sets `"truncated": true`. A missing or blank paste returns 400.

The POST reader caps the request body at 512 KiB of UTF-8 bytes. A declared larger `Content-Length` is refused without reading the stream, and a chunked body is cancelled at the first chunk over the cap (413).

## Success response

Status 200 with JSON:

```json
{
  "ok": true,
  "registryVersion": 2,
  "knownRows": 6,
  "matched": 1,
  "truncated": false,
  "severityOrder": ["benign", "informational", "cosmetic", "nuisance", "actionable"],
  "rows": [
    {
      "id": "row-id",
      "title": "Short row title",
      "severity": "actionable",
      "meaning": "Plain explanation of the condition.",
      "refs": [123],
      "docs": null,
      "fixedIn": null,
      "note": null
    }
  ],
  "receipt": "Plain-text receipt for pasting into an issue or chat."
}
```

Rows are sorted from most severe to least severe (reverse `severityOrder`), so `actionable` rows come first and `benign` rows last. `registryVersion`, `knownRows`, and `severityOrder` come from the registry itself. The current registry version is 2.

## Error response

Errors return JSON with `ok: false` and a short `error`:

| Status | When | Shape |
|--------|------|-------|
| 400 | Missing or blank paste | `{ ok: false, error, fix }` |
| 400 | POST body is not JSON content type | `{ ok: false, error, fix }` |
| 413 | POST body over 512 KiB cap | `{ ok: false, error, fix }` |
| 500 | Unexpected handler failure | `{ ok: false, error: "Ailment check unavailable; check the Workers logs." }` |

A 200 answer with zero rows means no row in this registry matched the paste. It does not mean the install is healthy.

## Privacy

The handler does not store the paste. It logs only an error message on a 500 path, never the submitted value. The browser page runs the same matcher locally and does not call this endpoint unless a caller or agent chooses to.
