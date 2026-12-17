---
version: 0.8.6
permalink: /reference/theme
layout: default
title: Theme API
description: The theme API - palette faces, the zero-dependency ANSI renderer, and NO_COLOR/piped-output behavior.
nav_order: 134
---

# Theme API

Styling utility for CLI/UI output.

> Internal use mostly - for consistent formatting.

## Exports

| Export | What |
|--------|------|
| `create(mode)` | Create a `Theme` with a mode string (default `'cli'`) |
| `Theme` | Theme class (`new Theme({ mode, prefix })`) |
| `vant` | Styled VANT brand |
| `vantHeader` | Bracket style |
| `ok` | `✓` green check |
| `fail` | `✗` red X |
| `warn` | `⚠` yellow |
| `info(text)` | Blue info shortcut - shares its name with the `ℹ` icon and shadows it in the export list (JS last-key-wins) |

Also exported: `default` (a `Theme` in `cli` mode), `status` helpers, `success`/`error`/`warning`/`primary`/`dim`/`bold`, `sanitize`, `chalk`, `mcp` helpers, `applyToMCP`, `STATUS_ICONS`, `STATUS_COLORS`, and the multibrain `getBrainThemeConfig`/`setBrainThemeConfig`/`getStackThemeConfigs`.

## Modes

The default theme runs in `cli` mode; an `mcp` mode exists for the MCP result-shape helpers (`applyToMCP` with status/icon/color). There is no `json`/`html` enforcement - `create(mode)` just stores the mode string.

## Usage

```javascript
const theme = require('vant/lib/theme');

console.log(theme.vant);     // VANT (cyan bold)
console.log(theme.ok);       // ✓
console.log(theme.fail);     // ✗

const myTheme = new theme.Theme({ mode: 'cli', prefix: '[MYAPP]' });
console.log(myTheme.status('ok', 'done'));
const plainTheme = theme.create('cli'); // mode string only; default prefix
```

---

## Related

- [Style Guide](/vant/reference/code-comments) - how CLI output strings roll