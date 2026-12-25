---
version: 0.8.6
permalink: /reference/stream
layout: default
title: Stream API
description: The stream API - async named work queues, job leases, and stream events.
nav_order: 132
---

# Stream API

Async queues and streaming jobs.

## Functions

| Function | What |
|----------|------|
| `enqueue(streamName, task)` | Add a task to a named stream (auto-creates the stream) |
| `poll(streamName, options?)` | Get the next job from a stream |
| `complete(workId, result)` | Mark done |
| `fail(workId, error)` | Mark failed |
| `list(streamName, options?)` | List jobs in a stream |
| `info(streamName)` | Stream details |
| `peek(streamName)` | Peek without dequeue |
| `stats()` | Stream stats |
| `lease(workId, agentId, ttlMs?)` | Lease a job (default TTL 60000 ms) |
| `release(workId)` | Release lease |
| `watch(event, callback)` | Subscribe to a stream event |
| `unwatch(event, callback)` | Unsubscribe |
| `create(streamName, options?)` / `deleteStream(streamName)` | Stream lifecycle |
| `init()` / `load(streamName)` / `checkLease(workId)` | Rehydrate and lease checks |

## Usage

Stream functions are stream-scoped - the stream name comes first:

```javascript
const stream = require('vant-os/lib/stream');

// Enqueue a task on a named stream (auto-creates it if new)
await stream.enqueue('tasks', { type: 'task', data: { x: 1 } });

// Poll the next job from that stream
const job = await stream.poll('tasks');
if (!job) throw new Error('no task pending');
const id = job.id;

// Lease (for distributed workers; workId, agentId, ttlMs)
const leased = stream.lease(id, 'worker-1', 5000);

// Complete
await stream.complete(id);

// Stats (synchronous)
const s = stream.stats();
// → { streams: { tasks: { total, pending, working, completed, failed } }, leases, watchers }
```

There is no hard `init()` gate: `enqueue` auto-creates a stream by an unknown name, and the optional `stream.init()` just rehydrates previously persisted streams from the brain corpus into memory (call it if you need pre-existing streams before your own enqueues). Also exported: `emit`, and the multibrain `listStack`/`getStackStreamInfo`/`getStackStats`.

## Job States

| State | Meaning |
|-------|---------|
| `pending` | In queue |
| `working` | Currently leased |
| `completed` | Done successfully |
| `failed` | Error occurred |

---

## Related

- [Events](/vant/operations/events) - posting and subscribing agent messages
- [Multi-Agent Crews](/vant/multi-agent/agents) - agents and task sharing