---
version: 0.8.6
permalink: /reference/vector-modes
layout: default
title: Vector Modes
description: The retrieval mode key - git, vector, or local - and what each one resolves to.
nav_order: 125
---

# Vector Modes

> One key picks where the vector index lives.

**Status: shipped in this tree.** `lib/vector-modes.js` is the resolver, `lib/config.js` carries the key and its env inventory rows, and `vant health` prints one `vector-mode` row. Retrieval uses the lane: `search.hybrid` asks the resolved mode for its ranking and fuses it with BM25 by reciprocal rank (vant#712). `getStorage('vector')` attaches the lane connector, so the mode is the store, not a label. The git lane's upstream gaps are [Vant #713](https://github.com/dhaupin/vant/issues/713) and mycelium #49-#52.

## The key

| Key | Values | Default | Env |
|-----|--------|---------|-----|
| `vector.mode` | `git`, `vector`, `local` | `local` | `VANT_VECTOR_MODE` |
| `vector.path` | path to a committed `MYCS3` base | none | `VANT_VECTOR_PATH` |
| `vector.url` | vector service base URL | none | `VANT_VECTOR_URL` |

An unknown value is refused. It does not fall back to a mode that happens to work. This follows the house rule that a typo must not read as a pass. The same rule holds for the store: `git` with no `vector.path` is a refusal from the connector, not a quiet read of some other index.

## What each mode resolves to

| Mode | Store | Writer | Needs |
|------|-------|--------|-------|
| `git` | Committed `MYCS3` base plus an append-only `MYCD3` delta | Local file append, then a git commit | Nothing at run time |
| `vector` | Sidecar or remote index behind the vector connector boundary | The connector | A running sidecar or a reachable service |
| `local` | In-process `VectorStorage` | The process | Nothing |

`git` and `vector` are equal modes. Both answer `add`, `search`, `delete`, and `health` through the same connector boundary, so `search.hybrid()` and the MCP tools do not need to know which one is active.

`search.hybrid` reads the mode and fuses the lane ranking with the BM25 ranking by reciprocal rank. The join is the corpus id: a brain document `geometry/coordinates` meets its chunks `geometry/coordinates#000`. A lane that cannot answer does not fail the search. It answers BM25 and the payload says `vector: { ok: false, degraded: true }` with the reason. A degraded answer never reports `fusion: 'rrf'`.

`local` stays as the in-process fallback. It is what runs today when no connector is configured.

## The three surfaces a mode fills

A mode is not a flag on one module. It fills three surfaces:

| Surface | Job |
|---------|-----|
| `lib/connectors/<mode>.js` | The read and write boundary the vector store calls |
| `lib/adapters/<mode>.js` | Turn brain files and docs into rows for that store |
| srv (sidecar or local server) | The health answer and the wire contract, when the mode has a process |

The `git` mode has no server. Its health answer is the base checksum, the delta record count, and the codec it was written with. The `vector` mode answers over HTTP with a contract number.

## Example

```sh
# env (highest precedence), or set the same values with
# `vant config set vector.mode git` and `vant config set vector.path ...`
VANT_VECTOR_MODE=git VANT_VECTOR_PATH=models/public/vant/index.mycs3 \
  vant search "how does the audit chain work"
```

`config.ini` is not read by the config layer; use an environment variable or brain config.

Ask the resolver what it will do before you run it:

```sh
VANT_VECTOR_MODE=git node -e "console.log(require('./lib/vector-modes').resolve())"
# { mode: 'git', kind: 'files', connector: 'git-vector', adapter: 'git-vector',
#   source: 'env', reason: 'VANT_VECTOR_MODE=git', detail: 'git-tracked MYCS3 + append-only MYCD3 delta (no daemon)' }
```

## Lane receipts

A measurement is only useful while it stays attached to the bytes it measured.
A receipt beside the snapshot binds the claim to the artifact:

```json
{
  "format": "lane-receipt@1",
  "lane": "git",
  "artifact": { "file": "index.mycs3", "sha256": "…", "bytes": 4194304 },
  "space": { "dim": 384, "count": 1200, "codec": "f32" },
  "reader": { "commit": "2584986…", "contract": "MYCS3" },
  "evidence": { "probes": 50, "hits": 47, "recall": 0.94, "measuredAt": "…" }
}
```

`recall` is **derived** from `hits / probes`, never declared: a receipt claiming
a number its own counts do not support is refused
(`E_RECEIPT_EVIDENCE_UNSOUND`). The receipt is verified against the file
whenever the git lane connects, and `health().receipt` reports the verdict:

| Code | When |
|------|------|
| `E_RECEIPT_ARTIFACT_CHANGED` | the file's sha256 or size is no longer what was measured |
| `E_RECEIPT_SPACE_CHANGED` | dim, count or codec disagrees with the loaded snapshot |
| `E_RECEIPT_READER_CHANGED` | a different vendored reader commit would parse it - re-measure |
| `E_RECEIPT_EVIDENCE_UNSOUND` | the claimed recall is not `hits / probes` |
| `E_RECEIPT_FORMAT` | not a `lane-receipt@1` document |

A **missing** receipt is `present: false` and is not a failure; only a receipt
that is there and disagrees refuses. Build one with `lib/lane-receipt.js`:

```javascript
const laneReceipt = require('./lib/lane-receipt');
const receipt = laneReceipt.build({
    lane: 'git',
    file: 'models/public/vant/index.mycs3',
    space: { dim: 384, count: 1200, codec: 'f32' },
    evidence: { probes: 50, hits: 47 }
});
laneReceipt.write(receipt, 'models/public/vant/index.mycs3');   // …/index.mycs3.receipt.json
laneReceipt.verifyFor('models/public/vant/index.mycs3', { space: { dim: 384, count: 1200 } });
```

## Related

- [Git Vector Mode](/vant/integrations/git-vector-mode) - the workflow, the driver, and the measured costs.
- [Configuration](/vant/reference/config) - config keys and env vars.
- [Embed](/vant/reference/embed) - where the vectors come from.
