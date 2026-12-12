---
version: 0.8.6
permalink: /operations/log-retention
layout: default
title: Log redaction and retention
description: Every diagnostic line is scanned for credentials before it is written, and the optional log file has a byte ceiling, a file count and a retention age.
nav_order: 123
---

# Log redaction and retention

A log line is the most-copied artifact in an incident. It is pasted in chat,
attached to a ticket and shipped to a vendor, so a token inside one leaves the
machine with the log. `lib/redact.js` scans every line the audit logger writes,
and every payload it emits on the bus, before either leaves the process.

## What is redacted

Two mechanisms, both applied on every line:

- A known credential shape is replaced with `[REDACTED:<category>]`. The
  patterns are the egress filter's table (`lib/egress-filter.js`), which is the
  `scripts/scan-leaks.js` table. A shape the repository scan calls a leak is a
  shape the logger redacts.
- A value whose key names a credential (`token`, `apiKey`, `api_key`,
  `secret`, `password`, `passwd`, `credential`, `authorization`, `cookie`) is
  replaced whole with `[REDACTED:secret-key]`. This catches a value that has no
  recognisable shape, which the pattern table cannot.

A log line that cannot be scanned is replaced with `[REDACTED:unscannable]`.
That is the deliberate difference from the egress filter, which returns the
request unchanged on an internal error: losing a request is an outage, losing a
log line is not.

## What is not redacted

- A short password or a personal name written into prose. The pattern table
  matches credential shapes, not meaning.
- A brain path under `models/`, which can carry a person's name. The redactor
  masks `/home/<user>/` and `/Users/<user>/`, not a project path.
- A line written straight to `process.stderr` or `console` by a module that
  does not use `lib/audit.js`. The rule covers the logger, not every writer.

The honest reading: this is a known-shape filter plus a key-name rule. It
removes the common leaks, and it cannot promise that no secret ever reaches a
log.

## The log file

The logger writes to stderr by default, and stderr is the supervisor's file: its
rotation is not this tree's to guarantee. When the tree should own the file,
`lib/audit.js` offers `logFile(file, opts)`, which points the logger at a
bounded, rotating file:

```js
const audit = require('./lib/audit');

audit.logFile('.log/vant.log');                 // 8 MiB, 5 copies, 14 days
audit.logFile('.log/vant.log', { maxBytes: 2 * 1024 * 1024, maxFiles: 3, maxAgeDays: 7 });
```

| Bound | Default | Meaning |
|-------|---------|---------|
| `maxBytes` | 8388608 (8 MiB) | the live file rotates BEFORE a write crosses it |
| `maxFiles` | 5 | rotated copies `<file>.1` to `<file>.maxFiles`, so 6 files at most |
| `maxAgeDays` | 14 | a copy older than this is deleted when the file is opened |

A single line larger than `maxBytes` still lands, and the next write rotates it
away. A write that fails is counted in `sink.bounds()` and never thrown into the
caller: a diagnostic must not become an outage.

`createRotatingLog()` in `lib/redact.js` is the sink itself, for a caller that
wants the bounds without moving the logger.

## The receipt

`sink.bounds()` answers `bytes`, `rotations`, `expired`, `droppedFiles`,
`errors` and `lastError`, so an operator can tell a bounded history from one
that is quietly dropping every line.

## Tests

`tests/log-redaction.test.js` plants a GitHub token in a message, in the crew
bus envelope dump, in a data object and in an emitted bus payload, and asserts
that none survives. It rotates past the byte ceiling, ages a rotated copy past
the retention age, drives a sink that cannot write, and keeps one control line
unchanged. The ledger's own ceiling and its prune receipt are on the
[log bounds](/operations/logs) page.
