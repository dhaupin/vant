---
version: 0.8.6
permalink: /reference/entropy
layout: default
title: Entropy Patching Protocol
description: The entropy patching protocol - how geometry-engine slips are patched without rewriting sealed stores.
nav_order: 125
---

# Entropy Patching Protocol

> Lossless entropy scan + verbatim-segment patching for Vant v0.8.6
> (the pipeline lives in `lib/entropy-patch.js`; this page describes what
> IS shipped - see Path policy before running it)

## What is Entropy Patching?

**Entropy Patching** is a compression protocol that separates high-entropy data (unique, random-looking content) from low-entropy data (repeated, predictable patterns). It gives Vant a lossless, tamper-evident patch format (`.vpatch`).

### Why Does It Exist?

LLMs are token-limited. Loading 60+ brain files on startup is expensive. Entropy Patching enables:

1. **Tamper-evident lossless restore** - `decompress()` refuses any envelope whose seed no longer hashes its restored bytes
2. **Git-native diffs** - Segments are stored verbatim, so the diff story stays whole
3. **Selective inspection** - Read the scan stats without hydrating

## Path policy (read this first)

Input and output paths go through the VAF path gate (`lib/vaf.js checkPathTraversal`): **operate inside the repository tree**. Paths typed as system locations (`/tmp/`, `/home/`, `/etc/`, `/var/`, `/bin/`, `/opt/`, `/boot/`, `/dev/`, `/sys/`, `/proc/`, `/snap/`, `/lib*`), Windows drive letters, `~`/`$HOME` expansions, encoded traversal (`%2e%2e`, double-encoding), or anything containing `..` are blocked with `SECURITY_PATH_TRAVERSAL`.

The install this code was loaded from is exempt from the system-location list: a checkout that itself lives under `/home/` (a CI runner's `/home/runner/work/...`, a developer's `~/src/vant`) is the repository tree, not a system location, so an absolute path inside it is allowed. The exemption is decided on the normalized path, so `<install>/../../elsewhere` normalizes out of the tree and is still blocked, and the current directory is not treated as a root.

In practice, the compression examples below must use files under `models/`, `docs/`, or the repo root, not `/tmp` scratch files. Use a project-local working directory if you need scratch space.

This gate is deliberate and shared with every other CLI input path; do not file it as a bug.

## How It Works

### 1. Fixed-Chunk Entropy Scan

The algorithm splits data into consecutive fixed-size chunks (default 8 bytes) and calculates Shannon entropy for each chunk:

```text
Input: "aaaaaaaaXYaabcdefg..."
         ↓ entropy scan
Output: [stable][spike][stable][spike]...
```

**Shannon Entropy Formula:**
```text
H = -Σ P(x) log₂ P(x)  (normalized 0-1)
```

- `H < threshold` (default `0.85`) = predictable, repetitive (stable)
- `H >= threshold` = unique, random-looking (spike)

### 2. Stable vs Spike

| Type | Description | Example |
|------|-------------|---------|
| **stable** | Low entropy, repetitive | `aaaaaaaa`, `00000000` |
| **spike** | High entropy, unique | binary data, encrypted content |

### 3. Latent Seed

The seed is a STATUS ANCHOR: we sha256 the original source file to create:

```json
"latentSeed": "93f2e8bbb696dddb..."  // = lib/hash.sha256(original bytes)
```

You can compare the latent seed of two envelopes for the same source to see whether the source bytes changed, without decompressing them.

## Use Cases

### Use Case 1: Brain Compression

Compress a brain file (or a directory of them) for storage as `.vpatch` envelopes; restore exactly with `--decompress`:

```bash
# Compress one file into models/latent/
vant compress models/private/vant/goals.md -o models/latent

# Compress a directory of files
vant compress models/private/ -o models/latent
```

### Use Case 2: Generational Evolution

When a source file changes, run `vant compress` again. The new `.vpatch` stores the whole new source, not a spike-only diff, and Vant does not create a git commit for you:

```bash
# Compress the new chapter bytes, then commit the new envelope yourself
vant compress novel/chapter4.md --output novel/latent
git add novel/latent/chapter4.vpatch
git commit -m "Updated chapter 4"
```

### Use Case 3: Entropy Stats

Read scan statistics without writing a `.vpatch` or hydrating it:

```bash
# Get stats on any file
vant compress models/private/vant/goals.md --stats
```

## CLI Commands

### Statistics

```bash
vant compress <file> --stats

# Output:
# File: goals.md
# Size: 2,547 bytes
# Overall Entropy: 0.6234
# Compression Potential: LOW
```

### Compress

```bash
vant compress <file>              # Single file
vant compress <dir>/               # Directory
vant compress <file> -o <output>  # Custom output
vant compress <file> -w 16         # Custom window size
vant compress <file> -t 0.9       # Custom threshold
```

### Decompress

```bash
vant compress <file.vpatch> -d     # -d / --decompress
```

`-o` and `--output` set the output directory (default `models/latent`); `-d` and `--decompress` restore a `.vpatch` file.

## API Reference

The implementation is `lib/entropy-patch.js` (require it directly):

```javascript
const entropy = require('./lib/entropy-patch');
```

### scan()

Fixed-chunk entropy scan (the classifier behind everything else):

```javascript
const scanned = entropy.scan(buffer, { windowSize: 8, threshold: 0.85 });
// scanned.chunks: [{ offset, length, entropy: H(n), kind: 'stable'|'spike' }...]
// scanned.stats: { min, max, mean, overall, stableCount, spikeCount,
//                  totalPatches, byteCount, windowSize, threshold }
```

### getEntropyStats()

```javascript
const stats = entropy.getEntropyStats(buffer, opts);
// { byteCount, overall, min, max, mean, stableCount, spikeCount,
//   totalPatches, windowSize, threshold }
```

### compress() and decompress()

Lossless: segments store the ORIGINAL bytes verbatim (base64 in the envelope); `decompress()` concatenates them back and verifies the seed.

```javascript
const result = entropy.compress(bufferOrPath, outputDir, { windowSize, threshold });
// { path: '<out>/<name>.vpatch', latentSeed: <sha256 of ORIGINAL>, metadata, segments }

const back = entropy.decompress(vpatchPath, outputPath);
// { path, byteCount } - original byte length restored exactly
```

Tamper-evidence: the latent seed is `lib/hash.sha256` of the original content. `decompress()` recomputes it over the restored bytes and throws `ENTROPY_TAMPERED` on mismatch. The current code writes the output file before this check, so delete that file if the call refuses.

### shannonEntropy()

```javascript
entropy.shannonEntropy(buffer); // H(bytes), normalized 0-1
```

## Configuration

### Defaults

| Parameter | Default | Range | Description |
|-----------|---------|-------|-------------|
| `windowSize` | 8 | 1-1024 | Bytes per chunk |
| `threshold` | 0.85 | 0-1 | Entropy cutoff (H below = stable) |

### Adaptive Mode

Self-calibrating threshold from the data itself:

```javascript
const patch = entropy.createAdaptivePatch(buffer, { sensitivity: 1.5, windowSize: 8 });
// pass 1: mean/stddev of chunk entropies; threshold = mu + k*sigma
// patch.stats: { threshold, mu, sd, windowSize, sensitivity }
// patch.metadata: spike/stable counts at the calibrated threshold
```

**Algorithm:** `threshold = μ + k × σ` (mean + k × standard deviation of the file's chunk entropies, clamped to 0.01-0.99)

| Option | Default | Range | Description |
|--------|---------|-------|-------------|
| `sensitivity` | 1.5 | 0.1-10 | k-factor for threshold (lower = more spikes) |
| `windowSize` | 8 | 1-1024 | Bytes per chunk |

**CLI Usage:**
```bash
vant compress file.md --adaptive         # auto threshold
vant compress file.md -a -k 2.0         # custom sensitivity
vant compress file.md --stats           # view entropy stats first
```

### Tuning

- **Lower threshold** (`0.7`) = more segments labeled spike
- **Higher threshold** (`0.9`) = fewer spikes, faster processing
- **Larger window** = fewer chunks, coarser detection

## File Format

### .vpatch Structure (real envelope, lib/entropy-patch.js)

```json
{
  "version": 1,
  "format": "vpatch",
  "source": "identity.md",
  "createdAt": "2026-10-12T00:00:00.000Z",
  "params": { "windowSize": 8, "threshold": 0.85 },
  "latentSeed": "<sha256 of the ORIGINAL bytes>",
  "metadata": {
    "byteCount": 1714, "windowSize": 8, "threshold": 0.85,
    "min": 0.125, "max": 0.375, "mean": 0.3367, "overall": 0.3367,
    "stableCount": 215, "spikeCount": 0, "totalPatches": 215
  },
  "segments": [
    { "kind": "stable", "offset": 0, "length": 8, "entropyMax": 0.125 }
  ],
  "segmentsData": ["<base64 of the EXACT original bytes, per segment>"]
}
```

Lossless by construction: the concatenation of `segmentsData` (in `segments` offset order) IS the original file. `decompress()` restores it exactly and then checks the latent seed; see the tamper-evidence note above.

## Security

- Capability gate: output requires sandbox `canWrite`. Standalone library callers are denied by default when the sandbox is untouched or absent (`VANT_GATE_STRICT=0` restores the legacy advisory); Vant's operator entrypoints keep the one-advisory posture while the sandbox is untouched (same posture as `vant snapshot`/`vant clean`). An explicitly locked-down sandbox refuses with `CAPABILITY_NOT_ALLOWED`.
- Tamper-evidence: `decompress()` verifies the latent seed and throws `ENTROPY_TAMPERED` on mismatch. It writes the output file before the check, so delete that file on refusal.
- The `vant compress` command writes under the requested output directory (`models/latent` default). The `createAdaptivePatch` helper also writes `adaptive.vpatch` and a temporary `entropy-adaptive-*` directory in the current working directory.
- Hash source: `lib/hash.js` (the one hash source).

## Related

- [CLI Reference](/vant/reference/cli) - compress command

---

## Generational Optimization Guide

Tips for tuning Entropy Patching in production autonomous sessions.

### 1. The Sensitivity Sweet Spot

The `k` factor (sensitivity) controls threshold = μ + k×σ:

| k Value | Behavior | Use Case |
|--------|----------|----------|
| 0.5-1.0 | Lower threshold, more spikes | Token-limited agents |
| 1.5 | Default (balanced) | General use |
| 2.0+ | Higher threshold, less pruning | Agents feel "forgetful" |

**Tuning tips:**
- Agent feels "forgetful" -> increase k (pruning too much)
- Hitting token limits -> decrease k (too many spikes)

### 2. Calibration Phase (Recommended)

Run a quick calibration on first autonomous session:

```javascript
const patch = entropy.createAdaptivePatch(sample, { sensitivity: 1.5 });
console.log('Auto-calibrated threshold:', patch.stats.threshold);
```

`vant start` does not call this; run `createAdaptivePatch` yourself if you want the calibration during setup.

### 3. Semantic Seed (Anchoring)

The latent seed is a CONTENT anchor (sha256 of the original bytes), used for tamper evidence on restore. If you want a LLM-facing semantic anchor ("where to place" restored high-entropy data), store a summary in your brain alongside the .vpatch - the envelope is byte-discipline, not prose.

### 4. Generational Evolution

Track entropy drift across sessions by comparing `getEntropyStats()` on two versions of the source content (not on the `.vpatch` envelopes):

```javascript
const a = entropy.getEntropyStats(oldContent);
const b = entropy.getEntropyStats(newContent);
// |b.overall - a.overall| small = stable evolution; large = review
```
- [schema.md](/vant/reference/schema) - brain file schema

---

## Related

- [Prune](/vant/memory/prune) - where entropy thresholds decide aging
- [Storage](/vant/operations/storage) - the write path entropy monitors