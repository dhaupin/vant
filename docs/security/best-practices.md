---
version: 0.8.6
permalink: /security/best-practices
layout: default
title: Security Best Practices
description: Security best practices - the hardening checklist for a public-facing or multi-guest install.
nav_order: 72
---

# Tutorial: Security Best Practices

> Secure your Vant installation

## Token Security

### Don't Commit Tokens

```bash
# Add to .gitignore
echo ".env" >> .gitignore
echo "*.token" >> .gitignore
```

### Use GitHub Fine-Grained Tokens

Create at: github.com/settings/tokens

Required permissions:
- Contents: Read/Write
- Pull requests: Read/Write only if your workflow opens pull requests

```bash
# Create token with minimal scope
# Only give repo access, not entire account
```

## Network Security

### Use HTTPS Only

```bash
# Use an HTTPS git remote, and set GITHUB_REPO=user/repo in config.ini.
git remote set-url origin https://github.com/user/repo.git
```

### Firewall

```bash
# Block incoming traffic; allow only loopback doors you use
ufw default deny incoming
ufw allow from 127.0.0.1 to any port 3456 proto tcp  # REST sidecar
ufw allow from 127.0.0.1 to any port 3457 proto tcp  # MCP door
# Add 3467 for webhooks and 3468 for health when you use them
```

## Sandbox

### Enable Sandbox

Sandbox capabilities are DENY-by-default when explicitly configured; grant exactly what the agent needs:

```javascript
const sandbox = require('./lib/sandbox');

const s = sandbox.create({
    capabilities: {
        canRead: true,
        canWrite: true,
        canNetwork: false,  // deny network
        canExec: false      // deny exec
    }
});
```

(An untouched sandbox allows with a warning. Passing `capabilities` marks it explicitly configured, so the gate enforces the merged table: dangerous capabilities default to false, read defaults stay true. See [Sandbox](/vant/security/sandbox).)

## VAF

### Configure VAF

VAF has no `configure()`. Tuning happens through config keys read at load (`vant config set MAX_STRING_LENGTH 50000`, in the brain config or `vant.config.js`), the runtime `vaf.setConfig()`, or per-call options on `vaf.check()`:

```javascript
const vaf = require('./lib/vaf');

vaf.CONFIG.MAX_STRING_LENGTH;      // default 100000
vaf.CONFIG.BLOCK_PATH_TRAVERSAL;   // default true

// Per-call hardening
vaf.check(input, { name: 'input', type: 'string', maxLength: 50000 });
```

---

## Related

See [Security](/vant/security/) and [VAF](/vant/security/vaf).