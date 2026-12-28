---
version: 0.8.6
permalink: /security/airgap-propagation
layout: default
title: Airgap Propagation
description: Move a sealed brain or packet across an air gap with images or carrier lanes, without a network path.
nav_order: 71
---

# Airgap Propagation

Vant can move a brain or a traveler packet across an air gap with a file: a PNG, an SVG stone, a QR code, or another carrier lane. The target needs no network path to the source.

## Flow

1. The source install encodes the payload into a carrier file.
2. An operator moves the file by USB, disk, camera, or a one-way transfer.
3. The target install decodes or imports the file.
4. The target can encode a reply and send it back the same way.

The network footprint of the transfer is zero. The carrier file is the transport.

## Encode and decode a message

The generic message path is a library surface in `lib/stego.js`. The CLI exposes whole-brain `vant stego snapshot` and `vant horcrux` commands, not generic `vant stego encode` or `vant stego decode` verbs.

```javascript
const stego = require('./lib/stego');

// Embed a message into a PNG carrier. The password is optional.
stego.encode('GITHUB_REPO=owner/brain', 'carrier.png', 'propagated.png', {
    password: 'carrier-pass'
});

// Extract it on the other side.
const out = stego.decode('propagated.png', { password: 'carrier-pass' });
```

For a whole-brain transfer, use `vant stego snapshot` or `vant horcrux create`. A horcrux image is encrypted. A snapshot carries the brain in the stego format and should be protected by its own passphrase or transport control. For a traveler packet, pipe the packet JSON to `vant carrier encode <lane>` and decode a frame with `vant carrier decode <lane>`.

## Transfer

Move the carrier file by USB, disk, email attachment, or image upload. Treat the file as sensitive: a PNG with an embedded brain can leave the same data in a copy that looks like an image. Use a password or an encrypted horcrux when the transfer path is shared.

## Decode on the target

Decode a message with the library:

```javascript
const out = require('./lib/stego').decode('propagated.png', {
    password: 'carrier-pass'
});
// out is the embedded text
```

Decode a whole-brain horcrux with:

```bash
VANT_BRAIN_PASSWORD=pw vant horcrux inspect stone.svg
VANT_BRAIN_PASSWORD=pw vant horcrux restore stone.svg
```

Set `VANT_BRAIN_PASSWORD` to the stone password when the filename does not use the `<agent>-p_<password>.svg` boot convention inside a `boot/` directory.

Then configure the target and start Vant:

```bash
vant start
```

Sync is optional. An airgapped target can run fully offline from the restored brain tree.

## Use cases

| From | To | Method |
|------|----|--------|
| Cloud or office install | Local airgapped install | PNG stego or encrypted horcrux |
| Hosted install | Edge device | QR code or carrier lane |
| One airgapped install | Another | Carrier file over removable media |

## Bootstrap note for an airgapped agent

1. Clone or unpack Vant on the target machine.
2. Create `.env` or set the environment variables the install needs. Do not copy tokens onto shared media in plaintext.
3. Run `vant start`.
4. If a stego image or horcrux was supplied, decode it with `lib/stego.js` or restore it with `vant horcrux restore` before loading the brain.
5. Run `vant sync` only if the target has a network path and a configured provider.

## Related

- [Stego](/vant/memory/stego) - PNG steganography and snapshot commands
- [Horcrux](/vant/memory/horcrux) - encrypted brain-in-an-image
- [Horcrux Shards](/vant/security/horcrux) - split backups with quorum checks
- [Carriers](/vant/operations/relay-playbook) - carrier lanes for traveler packets
- [Security](/vant/security/) - security overview
