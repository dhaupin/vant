---
version: 0.8.6
permalink: /security/events
layout: default
title: Security events
description: One bounded schema for a security event, a projection from the audit ledger, and a flat transport line a collector can ingest.
nav_order: 93
---

# Security events

A security trail is only useful if another system can read it. The audit
ledger is hash chained and tamper evident, and its rows are free form: an
action string and whatever payload the emitter passed. A collector cannot alert
on that shape, because severity, outcome, code and actor are prose at best and
absent at worst.

`lib/security-event.js` is the one schema for such a row. This page states the
row, the two projections, the bounds and the refusals.

## The row

The schema id is `vant.security-event/1`. A row carries exactly these keys:

| Key | Meaning |
|---|---|
| `schema` | The schema id. Always the version this module writes |
| `event` | A `family:verb` name, for example `vaf:blocked` |
| `severity` | `info`, `low`, `medium`, `high` or `critical` |
| `at` | An ISO-8601 instant |
| `actor` | `{kind, id}` or null. An unnamed actor says null |
| `subject` | `{kind, id}` or null |
| `action` | The verb. Defaults to the verb of `event` |
| `outcome` | `allowed`, `denied`, `failed`, `error` or `unknown` |
| `code` | A refusal code such as `CAPABILITY_NOT_ALLOWED` |
| `correlation` | A bounded id or null |
| `detail` | A flat, bounded map |

`create(input)` validates the row and returns a frozen object.
`fromJSONL(toJSONL(row))` returns the same row, so a line survives a round trip.

Severity and outcome are derived from the verb when the caller does not name
them. A blocked or denied verb is `high` and `denied`. An unknown verb is
`medium`, because an unknown verb is not a quiet one. `code` is required: a
refusal with no code cannot be aggregated or alerted on.

## The ledger projection

The durable trail today is the audit ledger. `lib/audit.js` writes rows of the
form `{timestamp, action, data, seq, prev, hash}`.

`fromAuditRow(entry)` projects one such row:

- `at` is the row's own `timestamp`.
- `event` is the row's `action`, with the `event-wiring:` prefix removed.
- A payload key the schema knows is lifted. Every other payload key lands in
  `detail` under its own name.
- The chain link rides in `detail` as `ledgerSeq`, `ledgerHash` and
  `ledgerPrev`, so a shipped line still names the row it came from.
- A payload that carries no `code` gets `SECURITY_EVENT_UNCLASSIFIED`.

The projection is pure. It never writes to the ledger and never mutates the row
it reads.

## The transport projection

`toSiem(row)` flattens a row to dotted keys:

| Key | Value |
|---|---|
| `@timestamp` | The row instant |
| `event.schema` | The schema id |
| `event.action` | The `family:verb` name |
| `event.verb` | The verb alone |
| `event.outcome` | The outcome |
| `event.severity` | The severity word |
| `event.severity_number` | 1 for `info` up to 5 for `critical` |
| `rule.id` | The refusal code |
| `actor.kind`, `actor.id` | The actor, or null |
| `subject.kind`, `subject.id` | The subject, or null |
| `correlation.id` | The correlation id, or null |
| `detail` | The bounded detail map as a JSON string |

Every value is a string, a number, a boolean or null. Nothing nests, because a
nested shape would hand the parser a contract this module cannot promise.
`toSiemLine(row)` serializes one newline-terminated line in the key order above.

## Refusals

A row or a ledger entry that does not fit is refused with a typed code. It is
never repaired, truncated or guessed at.

| Code | Meaning |
|---|---|
| `E_SECURITY_EVENT_FIELD` | An unknown or missing field, or a value of the wrong type |
| `E_SECURITY_EVENT_VALUE` | A value outside its vocabulary, including an action that is not a `family:verb` name |
| `E_SECURITY_EVENT_BOUND` | A detail map that cannot ship: too many keys, a nested value, a long string or over the byte cap |

A ledger action that reads as a bare verb, such as `prune`, is refused, because
the schema cannot say which family it belongs to. A corrupt chain field, such
as a stringified `seq` or a hash that is not the 16-hex prefix, is refused too.

## Bounds

| Bound | Limit |
|---|---|
| Detail keys | 16 |
| Detail string | 256 characters |
| Detail total | 2048 bytes |
| Identifier | 128 characters |
| Event name | 96 characters |
| Action | 64 characters |
| Code | 48 characters |

The bound is enforced at creation, not at ship time. A collector line that can
grow to 10 MB is a second denial of service.

## What is wired

Every durable bus write in `lib/event-wiring.js` goes through the schema. One
boundary builds the row with `fromBusEvent()` and writes it with
`auditName()` and `auditData()`, so the row a listener writes and the row a
projection reads are the same shape. A denial, a storage error, a secret
lifecycle event, a stego operation and a sync failure all land as
`vant.security-event/1` rows.

Three rules hold at that boundary:

- **Additive.** Payload keys the schema does not own keep their top level place
  beside the row fields, so a reader of `data.path` or `data.error` still finds
  it. The schema owned keys come from the validated row, so a payload cannot
  set its own `detail`.
- **Flattened.** A payload value that is not a scalar becomes a bounded string.
  An Error becomes its message, anything else becomes JSON text, and the result
  is capped at 200 characters. A cut value ends in `...`, so a reader can see
  that it was cut.
- **Refused.** A payload the schema still cannot take writes the
  `SECURITY_EVENT_PAYLOAD_REFUSED` row with the schema's own code in `detail`.
  It never writes a partial or unbounded row, and it never drops the record.

The census in `tests/security-event.test.js` derives the emitter list from
`lib/event-wiring.js` and reports all 13 emitters as `conforms`. A new emitter
fails that census until it gets a row, and an emitter that regresses to a hand
built writer fails pin S8b.

## Pins

`tests/security-event-schema.test.js` holds 9 pins over the ledger projection,
the transport shape and the refusals. E8 is a control: it grades the shared
payload lifting that the change refactored, and it passes on both trees.
`tests/security-event.test.js` holds 14 pins over the schema, the bounds, the
wire line and the emitter census.
`tests/security-event-wiring.test.js` holds 8 pins over the boundary itself:
the row a denial writes, the additive payload keys, the flattening, the refusal
row, every emitter, and the control that a missing ledger writer is not a new
failure. W6 is that control.
