---
version: 0.8.6
permalink: /operations/replay-watermark
layout: default
title: Replay Watermark
description: A stored per-route, per-sender freshness mark that refuses a captured signed webhook after the in-memory pool forgets it.
nav_order: 88
---

# Replay watermark

A replay attack captures one signed request and sends it again. The webhook receiver already had a bounded in-memory pool, so a captured request was refused until that pool forgot it. Traffic from the attacker controls when the pool forgets.

## The mark

`lib/replay-watermark.js` stores one number per route and declaring sender: the highest freshness stamp that origin has had accepted. The store is a sibling of the replay ledger, with the ledger's `.json` suffix replaced by `.watermark.json` (so `replay.json` becomes `replay.watermark.json`), written atomically with mode `0600`.

Keying per sender matters. A mark is one origin's clock, so a fresher event from sender B must not refuse sender A's slightly older event on the same route. Inside one sender, a stamp below its own mark is the captured-envelope shape and is refused.

A stamp strictly below the mark is refused with HTTP 409. The stored mark survives pool eviction and process restarts, so a captured envelope the in-memory pool has forgotten is still refused.

Three rules keep honest traffic working:

- The comparison is strictly below, so a burst inside one millisecond is not a false positive.
- The mark is capped at the current time, so an envelope dated in the future cannot refuse honest traffic behind it.
- A missing or unreadable store answers an empty store. A cold start never refuses an honest request.

## Timestamp-less sources

A signature over bytes with no timestamp has no ordering. Its only defence is a set that forgets, so a timestamp-less envelope is now refused with HTTP 401.

Name such a route to keep it working. The value is a comma-separated list of route names, or `*`:

```ini
VANT_WEBHOOK_TSLESS_ALLOW=github,stripe
```

Until a GitHub-shaped route is named, it answers 401. This is a deliberate contract change, not a bug.

## Knobs

| Variable | Default | Purpose |
|---|---|---|
| `VANT_WEBHOOK_WATERMARK_LEDGER` | `<ledger without .json>.watermark.json` | Store path |
| `VANT_WEBHOOK_TSLESS_ALLOW` | empty | Routes exempt from the timestamp rule |

## Named limits

- Equal-millisecond duplicates rely on the signature pool, not the mark.
- One sender that delivers an older event after a newer one is refused. Its retries with the same bytes still answer 409.
- An envelope that names no sender shares the route-only mark with every other unnamed sender on that route.

## Pins

`tests/replay-watermark.test.js` (10 pins, including W1b for a header-stamped route). Disabling only the watermark seam turns the three refusal pins red and leaves the controls green. Disabling only the timestamp-less branch turns the policy pin red. The crashtest row `webhook-replay-watermark` grades the same behaviour from outside.
