---
version: 0.8.6
permalink: /reference/node-registry
layout: default
title: Node Registry API
description: The node registry API - register, list, and ping mesh peers from your install.
nav_order: 127
---

# Node Registry API

Peer discovery system for distributed Vant nodes.

## Functions

| Function | What |
|----------|------|
| `register(node)` | Register peer (`{id, name, host, port}` - id = principal, name = node) |
| `discover(filter)` | Find peers (optional `status`, `name`, and `timeout` ms; timeout defaults to 30000) |
| `heartbeat(nodeId)` | Keepalive |
| `refresh({ force }?)` | Re-read persisted peers and merge unknown ids (throttled 2s; `force: true` bypasses) |
| `unregister(id)` | Remove peer |
| `get(id)` | Get peer info |
| `list()` | All peers |
| `resolvePrincipal(id)` | Transport-id to principal mapping |
| `getStats()` | Registry stats |

Registration enforces a quarantine gate: a quarantined agent is refused with `{ error, code: 'E_QUARANTINED' }` and is not added as a peer. If the trust ledger cannot be read, registration fails closed with `E_TRUST_UNREADABLE`.

## Usage

```javascript
const registry = require('vant-os/lib/node-registry');

// Register a peer (sync; ids become vetting anchors)
registry.register({ id: 'acme-1', name: 'acme-node', host: '192.0.2.10', port: 4891 });

// Discover
const peers = registry.discover({ status: 'alive' });

// Heartbeat
registry.heartbeat('acme-1');

// List all
const all = registry.list();
```

---

## Related

- [Buses](/vant/reference/stream) - the striped bus the node registry sizes
- [Multi-Agent Crews](/vant/multi-agent/agents) - agent process topology