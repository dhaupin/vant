---
version: 0.8.6
permalink: /security/vaf
layout: default
title: VAF
nav_order: 68
description: VAF, the Vant Application Firewall - input validation for every write path.
---

# VAF

VAF, the Vant Application Firewall, validates all input before it reaches storage, the runtime, or the MCP surface.

## What it checks

- Type and shape validation
- Length limits
- Path traversal
- Word and command stacking
- Content filtering (script injection, control characters)
- File extension allowlists

## Check

Validate input:

```javascript
const vaf = require('./lib/vaf');

vaf.check('input', { name: 'input', type: 'string', maxLength: 500 });
```

### Options

| Option | What |
|--------|------|
| `type` | Expected input type |
| `name` | Field name for error messages |
| `required` | Must be present |
| `maxLength` | Max string length |
| `allowContent` | Skip content filtering (for arbitrary text like commit messages) |
| `category` | Validation category |

## Blocked patterns

| Pattern | Example |
|---------|---------|
| Path traversal | `../etc/passwd` |
| Word stacking | `vant vant vant` |
| Command stacking | chained shell metacharacters |
| Script injection | `<script>` tags |
| Unsafe extensions | outside the allowlist |

## Configuration

Tuning happens through the `CONFIG` surface, config keys, or the module's runtime helpers:

```javascript
const vaf = require('./lib/vaf');

vaf.CONFIG.MAX_STRING_LENGTH;      // default 100000
vaf.CONFIG.BLOCK_PATH_TRAVERSAL;   // default true

vaf.setConfig('MAX_STRING_LENGTH', 50000); // current process only
vaf.setConfig({ MAX_DEPTH: 6 });           // object form
vaf.reloadConfig();                        // read the config-backed limits again
```

`MAX_STRING_LENGTH` and `BLOCK_PATH_TRAVERSAL` can be set in config (`vant config set`, from the brain config or `vant.config.js`, not `config.ini` or the environment) and are read at load time. Other exposed validators: `validateString`, `validateObject`, `validateSafePath`, `checkPathTraversal`, `checkContent`, `sanitizeContent`, `checkFileExtension`, `checkWordStacking`, `checkCommandStacking`, `sanitize`, `middleware`, `getStatus`, plus the rate-limit seam `checkRateLimit`/`recordFailedAttempt`/`isBlocked` and `reset`.

## Integration

VAF runs on brain writes in the pipeline (`lib/pipeline.js` checks the category, key and content), on MCP tool arguments and on headless server inputs. Storage paths also call `vaf.checkPathTraversal` before file access.

```javascript
// Brain writes pass through the pipeline's VAF checks
brain.write('category', 'file', content);
```

## Related

- [Security](/vant/security/) - Security overview
- [Sandbox](/vant/security/sandbox) - Execution isolation
- [Encryption](/vant/security/encryption) - Crypto primitives
