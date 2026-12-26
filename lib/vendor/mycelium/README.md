# Vendored mycelium files

Vant serves the same vector lane two ways, and both must work from this tree
alone: **git mode** reads a committed `MYCS3` file plus a `MYCD3` delta, and
**vector mode** talks to a mycelium sidecar. Neither may need a mycelium
checkout, a Python process or a server to load, so the four files below are
copied in and pinned by commit.

| File | Source (dhaupin/mycelium @ `2584986`) |
| --- | --- |
| `mycelium-snapshot.js` | `integrations/vant/lib/mycelium-snapshot.js` |
| `codec-core.js` | `shared/codec-core.js` |
| `../../connectors/mycelium.js` | `integrations/vant/lib/connectors/mycelium.js` |
| `../../adapters/mycelium.js` | `integrations/vant/lib/adapters/mycelium.js` |

`VENDOR.json` records the commit, the upstream hashes and the local patches.

## Why vendored, not required

- The reader is two plain CommonJS files with no dependencies. A `require` into
  a sibling checkout would make Vant's index unreadable on a machine that has
  no mycelium clone.
- The bytes are a contract (`MYCS3` / `MYCD3`), not an API. A pin plus a test
  is the honest way to depend on a format. The checksum only proves the bytes
  are the bytes; the pin proves which reader produced them.

## Local patches

All are marked `[vant-vendor]` in the source; `VENDOR.json` holds the upstream
and local hash of every file.

1. `codec-core` is required locally (`./codec-core`) instead of the mycelium
   monorepo path `../../../shared/codec-core`.
2. A zero-byte `<file>.delta` sidecar reads as "no records". A git checkout or
   a `touch` can leave that placeholder, and a good snapshot must not become
   unreadable because of it (mycelium#50).
3. `lib/connectors/mycelium.js` exports `create`, an alias of the upstream
   `mycelium(config)` factory, and `lib/adapters/mycelium.js` adds
   `create(config)` which injects `VectorStorage` from `../storage/vector`.
   Both exist because `lib/vector-modes.js` builds every lane through
   `create(config)` - that is what makes `git` and `vector` equal modes.
4. `connect()` accepts contract 2 only (upstream accepted 1 or 2). Contract 1
   has no `/get-many`, `/compare-and-set` or `/write-batch`, so accepting it
   moved the failure from `connect()` to the first caller that needed a route
   the sidecar never had (vant#711). It is refused as
   `E_MYCELIUM_CONTRACT_UNSUPPORTED` (vant#710).
5. `lib/connectors/git-vector.js` refuses a `MYCS4`/`MYCD4` container with
   `E_MYCELIUM_FORMAT_UNSUPPORTED` before the reader parses it (vant#710).
   `formatOf()` is the one place that answers which container version a file
   carries; a newer one is a deliberate re-vendor, not corruption. The reader
   has understood MYCS4's layout since the `2584986` re-vendor, so the refusal
   is now the LANE's contract (this lane writes MYCS3 and journals MYCD3), not
   a limit of the reader - enabling MYCS4 is a deliberate change with its own
   fixture.
6. `lib/adapters/mycelium.js` screens every write for provenance (vant#624):
   `_screen()` grades each document with `searchTrust.indexVerdict`, quarantines
   a tainted one, and `indexBrain` reports what it dropped. The adapter used to
   reach `connector.addBulk` directly and bypass the trust verdict entirely.
7. `lib/connectors/mycelium.js` refuses redirects (`redirect: 'manual'` plus an
   explicit 3xx/opaqueredirect refusal that cancels the body), omits ambient
   credentials, and bounds response reads at 32 MiB with a content-length
   pre-check, reader cancellation on overflow, and typed timeout/read errors.
   The `X-Mycelium-Token` header can no longer be replayed to a redirect target,
   and a runaway sidecar answer cannot exhaust memory.

## Re-vendoring

Copy the four files from the new commit, re-apply the `[vant-vendor]` patches,
update `VENDOR.json`, and run `node --test tests/git-vector.test.js
tests/vector-mode-parity.test.js tests/mycelium-pin.test.js`. When the format
changes (`MYCS4`, a new codec, a new delta op), the reader must be bumped
deliberately - never silently.

The `2584986` re-vendor (T1003-VANT-WCXDN) moved the reader from 36,858 to
71,120 bytes: MYCS4 section directories, a codec alias table, and manifest /
payload / delta-key validation with explicit bounds. Upstream's connector and
adapter changes were additive (`healthAsync`, `verifyAsync`, `backupAsync`,
`callAsync`, `flushAsync`, `collection` passthrough), so the patches re-applied
without a rebase. The delta-sidecar patch (`mycelium#50`) is still required:
upstream still throws on a zero-byte `<file>.delta`.

## Upstream gaps this lane works around

- mycelium#49: a delta journal needs a git merge driver (the magic appears once
  per file); two branches writing one key merge last-write-wins with no marker.
- mycelium#50: an empty delta sidecar is refused (patched here).
- mycelium#51: the Vant snapshot connector rewrites the whole base on every
  write; this lane appends instead.
- mycelium#52: two compacted branches do not converge byte-for-byte because key
  order follows history.
