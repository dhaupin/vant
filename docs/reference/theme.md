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

Also exported: `default` (a `Theme` in `cli` mode), `status`, `label`, `section`, `subsection`, `value`, `vantError`, `success`/`error`/`warning`/`primary`/`dim`/`bold`, `sanitize`, `chalk`, `mcp` helpers, `applyToMCP`, `STATUS_ICONS`, `STATUS_COLORS`, and the multibrain `getBrainThemeConfig`/`setBrainThemeConfig`/`getStackThemeConfigs`.

## Modes

The default theme runs in `cli` mode; an `mcp` mode exists for the MCP result-shape helpers (`applyToMCP` with status/icon/color). There is no `json`/`html` enforcement - `create(mode)` just stores the mode string.

## MCP theme status

`lib/theme.js` ships the helpers and CLI output uses them today (health, help, lock, config), but the MCP server returns plain JSON and does not decorate responses with `_theme` yet. The planned `_theme` object has optional `status`, `icon`, `format`, `color`, and `priority` fields. Clients must ignore unknown fields, and servers can adopt the helpers incrementally. The design RFC is `labs/rfc-mcp-theme.md`; `lib/theme.js` exports `STATUS_ICONS`, `applyToMCP`, and the `mcp.success`, `mcp.error`, `mcp.warn`, `mcp.loading`, and `mcp.info` response builders.

## Usage

```javascript
const theme = require('vant-os/lib/theme');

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