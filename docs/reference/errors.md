---
version: 0.8.6
permalink: /reference/errors
layout: default
title: Error Codes
description: Every Vant error code - the stable strings, what triggers them, and the fix the message points to.
nav_order: 116
---
# Error Codes

Reference for all Vant error codes.

## Error Classes

| Class | Description |
|-------|-------------|
| `VantError` | Base error class (code + retryable flag) |

There is no `VantRetryableError` class - retryability is the `retryable` option on a `VantError`, checked as `error.retryable`.

## Door Error Bodies

The HTTP doors (REST and MCP) never put an internal error message on the wire (vant#686). A message written for a log quotes paths, module names and the caller's own input; that is free reconnaissance and the text most likely to be copied into a public bug report.

Every door error body is built by `errors.doorErrorBody()` and carries:

| Field | Meaning |
|-------|---------|
| `code` | The typed refusal code on a 4xx. A 5xx carries no code (the MCP door keeps its historical `INTERNAL` label). |
| `message` | A fixed sentence from the catalogue in `lib/error.js` (`DOOR_MESSAGES`, with a total status fallback). |
| `correlationId` | The id of this request. The raw detail, with its stack, is in the log under the same id. |
| `error` | Historical alias of `message`, kept for older clients. |
| `requestId` | Historical alias of `correlationId`. |

The status still comes from the one table, `errors.httpStatusFor()`; a 4xx keeps its class (401, 403, 404, 409, 429, 400) and a 5xx answers `Internal error`. To read the raw cause, grep the log for the correlation id - never the response body. The catalogue is total: every code in this reference answers a sentence, and `tests/error-surface.test.js` fails when a new code has none.

## Returned Refusals Keep Their 200

A tool handler can return a refusal instead of throwing one: `{ ok: false, code }`, `{ error, code }`, or an error row in a batch answer. A returned refusal keeps its 200. The door puts the refusal in the body. `tests/door-returned-status.test.js` pins this decision.

The 200 says "the door carried the call out". The body says what the tool decided. A returned refusal is a result, not a transport failure.

A 4xx would replace the body with a door error body (`{ code, message, correlationId }`). The caller would then lose the answer it asked for: the workId, the batch rows, the partial result. A 4xx that kept the payload would be a status the body does not match.

The shapes are not one shape. `{ ok: false }` is a refusal, but `{ query, results: [], error }` and `{ count: 0, sources: [], error }` are degraded successes, and a batch row's error is one row's verdict. The MCP schema gate answers `{ error: 'MCP_INPUT_INVALID' }`, where `error` IS the code, and a handler answers `{ ok: false, code }`. A door cannot tell these apart by field name, so it cannot pick a status without a per-tool contract.

The code is classed by `errors.httpStatusFor()`, so a client that wants a status can map it. A refusal the door RAISES is different: it answers the mapped status (400, 401, 403, 404, 409, 413, 429), and a 5xx answers `Internal error`.

## Error Codes

Common errors and their meanings.

### Configuration

| Code | Description | Retryable |
|------|-------------|-----------|
| `CONFIG_MISSING` | Required config not found | No |
| `CONFIG_INVALID` | Config value is invalid | No |

### GitHub

| Code | Description | Retryable |
|------|-------------|-----------|
| `GITHUB_AUTH` | Authentication failed | No |
| `GITHUB_NOT_FOUND` | Repository not found | No |
| `GITHUB_RATE_LIMIT` | API rate limit exceeded | Yes |
| `GITHUB_SYNC_FAIL` | Sync operation failed | Yes |

### Brain

| Code | Description | Retryable |
|------|-------------|-----------|
| `BRAIN_LOAD_FAIL` | Failed to load brain | Yes |
| `BRAIN_SAVE_FAIL` | Failed to save brain | Yes |
| `BRAIN_VERSION_INVALID` | Invalid brain version | No |

### Network

| Code | Description | Retryable |
|------|-------------|-----------|
| `NETWORK_TIMEOUT` | Request timed out | Yes |
| `NETWORK_OFFLINE` | No network connection | Yes |

### Lock

| Code | Description | Retryable |
|------|-------------|-----------|
| `LOCK_TIMEOUT` | Lock acquisition timed out | Yes |
| `LOCK_FAILED` | Failed to acquire lock | Yes |

### Steganography

| Code | Description | Retryable |
|------|-------------|-----------|
| `STEGO_ENCODE_FAIL` | Failed to encode message | No |
| `STEGO_DECODE_FAIL` | Failed to decode message | No |
| `STEGO_INVALID_PNG` | Invalid PNG file | No |
| `STEGO_MESSAGE_TOO_LONG` | Message exceeds capacity | No |
| `DECRYPT_FAIL` | Decryption failed | No |

### General

| Code | Description | Retryable |
|------|-------------|-----------|
| `UNKNOWN` | Unknown error | No |

## Handling Errors
Error codes and troubleshooting.

### Throw an Error

Errors live in lib/error.js (there is no `vant.errors` getter - require the module directly):

```javascript
const errors = require('./lib/error');

throw new errors.VantError('Failed to sync', {
    code: errors.CODES.GITHUB_SYNC_FAIL,
    retryable: true
});
```

### Retry Logic

```javascript
const errors = require('./lib/error');

await errors.retry(async () => {
    await syncBrain();
}, 3); // (fn, maxRetries, baseDelay=1000) - 3 retries
```

### Check if Retryable
Retry configuration.

```javascript
if (error.retryable) {
    await retry(error);
}
```

## Troubleshooting

| Error | Solution |
|-------|----------|
| `GITHUB_RATE_LIMIT` | Wait 1 hour or use different token |
| `GITHUB_AUTH` | Check GITHUB_TOKEN in .env |
| `NETWORK_OFFLINE` | Check internet connection |
| `LOCK_TIMEOUT` | Another agent holds the lock |

See also: [Troubleshooting](/vant/advanced/troubleshooting), [CLI Reference](/vant/reference/cli)

---

## Related

- [Troubleshooting](/vant/advanced/troubleshooting) - diagnosing and fixing errors
- [CLI](/vant/reference/cli) - commands can throw these too