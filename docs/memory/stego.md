---
version: 0.8.6
permalink: /memory/stego
layout: default
title: Stego
nav_order: 26
description: The steganography mechanism - hide data, and whole brains, in images. Behind horcrux and standalone recovery.
---

# Stego

> Hide data in images. The mechanism underneath [horcrux](/vant/memory/horcrux), also
> usable on its own for brain snapshots and recovery.

Vant can encode an entire brain (memory, learnings, decisions) into an image using LSB (Least Significant Bit) steganography. The pipeline is: serialize the brain to JSON, optionally encrypt with AES-256-GCM under a key derived by scrypt with a fresh random salt, then hide the payload in the image's low bits. Decoding reverses the process.

## What it is for

- **Brain snapshot:** save brain state as a profile picture.
- **Recovery:** restore a brain from any image.
- **Offline backup:** store a brain in plain sight.
- **Covert channel:** pass data between agents through image-only mediums.

## CLI

Hide the brain in an image:

```bash
vant stego snapshot --input=avatar.png --output=brain.png
```

Options: `--input` is the carrier image (default `avatar.png`), `--output` is the result (default `brain.png`), and `--encrypt` takes a password. Without `--encrypt`, the PNG payload is stored unencrypted.

Extract the brain again:

```bash
vant stego recover --input=brain.png --output=brain.json
```

Options: `--input` is the image with the hidden brain, `--output` is the JSON destination (optional), `--decrypt` takes the password.

Check how much an image can hold:

```bash
vant stego capacity --image=avatar.png
```

## Code

```javascript
const stego = require('./lib/stego');

// Encode a message into a PNG carrier
stego.encodeBrain(JSON.stringify(brainData), 'input.png', 'output.png', { password: 'optional-password' });

// Decode it back; the password is required for an encrypted payload
const decoded = stego.decodeBrain('output.png', { password: 'optional-password' });
```

Without a password, `encodeBrain` writes a plaintext `BRN:` payload, so pass a password for any payload that must stay secret. `stego.encodeBrainChunked(paths)` returns each image's capacity in bytes for planning a split payload; it does not write encoded chunks. Split the payload yourself and call `encodeBrain` for each carrier.

The same module carries the SVG variant that horcrux uses (`encodeSvg` / `decodeSvg`) plus the manifest functions behind [horcrux](/vant/memory/horcrux) boot-from-image.

## Capacity

One bit per pixel in the first channel is available, so capacity is roughly:

| Image size | Max payload |
|------------|-------------|
| 100x100 | about 1.2 KB |
| 256x256 | about 8 KB |
| 512x512 | about 32 KB |
| 1000x1000 | about 122 KB |

## Security notes

- Encryption is AES-256-GCM with scrypt key derivation (N=16384, r=8, p=1; random salt per message).
- Encoded payloads start with `BRN:`, or `BRN:ENC:` when encrypted, for detection.
- The auth tag prevents tampering; a modified image fails validation.
- Only PNG is supported for the snapshot flow.
- Edits to an encoded image can corrupt the payload.

## Related

- [Horcrux](/vant/memory/horcrux) - encrypted brain-in-image packaging, with zero-config boot from an image
- [Boot](/vant/essential/boot) - the startup sequence
