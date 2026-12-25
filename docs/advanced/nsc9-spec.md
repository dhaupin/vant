---
version: 0.8.6
permalink: /advanced/nsc9-spec
layout: default
title: NSC9 Spec
nav_order: 94
description: NSC-9 automation-reserved barcode specification. Draft.
---

# NSC-9 Automation Reserved Barcode Specification

> **Status**: Draft v0.1

## Overview

This spec defines the "NSC-9" barcode format for marking virtual/automation entities in the global EPCIS/UPC system. NSC (Number System Character) digits 6-9 are reserved by GS1 for future use. We propose using "9" to signify automation/virtual systems.

## Rationale

GS1 (Global Standards One) manages the global UPC/EAN system. Their reserved Number System Characters:

| NSC | Current Use | Proposed Use |
|-----|------------|--------------|
| 0 | Standard retail | - |
| 1 | Reserved | - |
| 2 | Variable weight | - |
| 3 | Pharmaceuticals | - |
| 4 | Restricted | - |
| 5 | Coupons | - |
| 6 | Reserved | Future use |
| 7 | Reserved | Future use |
| 8 | Reserved | Future use |
| **9** | Reserved | **Automation/Virtual** <- PROPOSED |

Using NSC "9" provides:
- A reserved GS1 prefix that is not assigned to physical products
- Self-documenting semantics ("9" = virtual entity)
- A numeric string that barcode printers can render, though standard UPC scanners treat it as invalid

## Format Specification

### Basic Format

```text
NSC-9: 9-FACILITY-SEQUENCE-CHECK
        │ └─ Check digit (0-9)
        └─ Internal sequence (0-99999)
└──────┬── Manufacturing/Facility code (10000-99999)
       └─ NSC digit (always "9")
```

- **Total digits**: 12 (compatible with UPC-A scanning)
- **Facility range**: 10000-99999 (avoids real manufacturer codes 01000-09999)
- **Sequence range**: 00000-99999

### Storage Key Format

When storing in quasicrystal:

```text
data/{first2}/{FACILITY_SEQUENCE_CHECK}.json
```

Example: `data/87/87962_49853_4.json`

### Barcode Generation

From any content (deterministic):

```javascript
function generateAutomationBarcode(content) {
    const hash = crypto.createHash('sha256').update(content).digest('hex');
    const facility = 10000 + (parseInt(hash.slice(0,5), 16) % 90000);
    const sequence = parseInt(hash.slice(5,10), 16) % 100000;
    const checksum = parseInt(hash.slice(-1), 16) % 10;
    return `9-${facility}-${sequence}-${checksum}`;
}
```

## Use Cases

### Vant Memory System

- `vant_memory_address` stores data in the brain's geometry store and returns an NSC-9 pointer frame
- The frame derives from the brain name and a generated storage key, not from the content; storing the same data twice can give two frames
- The frame is lossy and does not carry the data; retrieval needs the frame and the stored geometry record

### Automation Agents

- Each automation gets permanent identity via barcode
- State persisted across sessions
- Discoverable via geographic distribution

### Virtual Inventory

- Track non-physical assets (API keys, secrets, configs)
- The frame points to a packet that the receiver verifies
- The address space is finite: 90,000 facility values by 100,000 sequence values

## Comparison

| Aspect |Traditional DB | NSC-9 Quasicrystal |
|-------|-------------|----------------|
| Lookup index | Required | Required for the packet; the frame holds only a lossy pointer |
| Scale limits | Yes | Finite (90,000 x 100,000 frames) |
| Self-authenticating | No | Yes, against the packet the receiver holds |
| Distribution | Centralized | Distributed |
| Collision risk | Birthday paradox | Possible (the pointer frame is lossy) |

## Compatibility Notes

- NSC-9 barcodes **look like** invalid UPCs to standard scanners
- Physical product scanners will reject or not recognize them
- This is INTENTIONAL, marks as automation-only
- Can still be scanned as raw numeric strings

## Future Considerations

1. Registration with GS1 for formal namespace
2. Sub-divisions (e.g., 90-94 for different automation types)
3. Integration with EPCIS (Electronic Product Code Information Services)
4. The industrial playbook (two-lane integration, router object, and pilot line) is recorded in [prd-automation.md](https://github.com/dhaupin/vant/blob/axolotl/labs/prd-automation.md).

## Authors

- OpenHands / Vant system

## References

- GS1 GTIN specification: https://www.gs1.org/standards/gtin
- UPC-A format: 12 digits
- EAN-13 format: 13 digits

---

## Related

- [Encryption](/vant/security/encryption) - data-at-rest protection nsc9 composes with
- [Storage](/vant/reference/storage) - where sealed archives persist