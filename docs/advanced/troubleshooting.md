---
version: 0.8.6
permalink: /advanced/troubleshooting
layout: default
title: Troubleshooting
description: The troubleshooting map - symptom, diagnosis, and fix for the most common failures.
nav_order: 99

---
# Troubleshooting

Common issues and fixes.

> **Paste first, diagnose second.** Before hand-diagnosing any CLI output, run it
> through the [Ailment Checker](https://vant.creadev.org/ailments) - paste the
> output, get the known-issue rows back (what it is, how bad it is, the issue
> refs). Agents can skip the browser:
>
> ```bash
> curl -s 'https://vant.creadev.org/api/ailments/check?q=PASTE-YOUR-OUTPUT-HERE'
> ```
>
> A clean result means the output matches nothing in the known-issues registry
> - it is a known-issue index, not a doctor - so carry on below, and file the
> paste with a new issue if it still looks wrong.

## Health Check Failures
Diagnose system health issues.

### Config not found
Create config file.

Error:

```text
Error: Config file not found
```

Run first-run setup, or the interactive wizard:

```bash
vant init
vant setup
```

### GitHub connection failed
Check GitHub credentials.

Error:

```text
Error: Cannot connect to GitHub
```

Debug steps:
- Check GITHUB_TOKEN in .env
- Verify repo exists
- Check network connection

## Sync Issues
Debug common issues.

### Merge conflict
Resolve version conflicts.

Error:

```text
Error: Merge conflict in brain
```

Resolve:
- `vant sync --pull` to see conflicts
- Resolve manually in brain files
- `vant sync --push`

### Rate limit exceeded
Handle API quota limits.

Error:

```text
Error: GitHub API rate limit exceeded
```

Wait:
- Wait for reset (usually 1 hour)
- Reduce sync frequency

## Brain Issues
Brain file structure and management.

### Brain not loading
Test brain loading.

```text
Error: Cannot load brain
```

**Fix**:
1. Check `models/private/<brain>/` exists (and run `vant migrate --status` on an old tree)
2. Verify brain files are valid markdown
3. Run `vant health`

### Memory lost

**Fix**:
1. Check GitHub for previous versions
2. `vant sync --pull` to restore

## Node Issues
Debug common issues.

### MCP not responding

**Fix**:
1. Check port `VANT_MCP_PORT` (default 3457) is not in use
2. Restart the MCP server: `vant mcp`

### Connection refused

**Fix**:
1. Verify node is running
2. Check firewall rules

## Common Commands
Available commands.

```bash
vant health          # Diagnose issues
vant health --quiet # Minimal output
vant rate          # Check rate limit
vant update        # Check for updates
```

## Advanced Issues
Advanced troubleshooting.

### Network Timeouts
Timeout configuration.

```text
Error: Request timed out
```

**Fix**:
- Increase POLLING_INTERVAL in the environment (export POLLING_INTERVAL=...) - config.ini has no reader for it
- Check firewall/network
- Use different network

### Large Brain

**Symptoms**: Slow loads, sync timeouts

**Fix**:
- Split brain into categories
- Use git LFS for large files
- Archive old lessons

### Git Corruption
Handle corrupted brain files.

```text
Error: fatal: unsafe repository
```

**Fix**:
```bash
git config --global --add safe.directory /path/to/repo
```

### Permission Denied
Fix permission errors.

```text
Error: Permission denied (publickey)
```

**Fix**:
- Use HTTPS with token (recommended)
- Or add SSH key: `git remote set-url origin git@github.com:user/repo.git`

### Token Expired
Fix token errors.

```text
Error: Token expired
```

**Fix**:
- Generate new token: https://github.com/settings/tokens
- Update .env file

## VAF Blocked Input

VAF (Vant Application Firewall) may block legitimate input:

### Blocked: Newlines
Handle blocked requests.

```text
Error: Content blocked: /\n/
```

**Fix**:
- Write multi-line content directly to `models/private/<brain>/filename.md`
- Don't pass newlines through MCP `vant_set_memory`

### Blocked: Path Traversal
Handle blocked requests.

```text
Error: Path traversal detected: ../etc/passwd
```

**Fix**:
- Use relative paths within project
- Don't use `../` in file parameters

### Blocked: Script/XSS
Handle blocked requests.

```text
Error: Content blocked: /<script>/
```

**Fix**:
- Don't include `<script>`, `javascript:`, or `on*=` in inputs
- For HTML content, write directly to files

### Blocked: Shell Commands
Handle blocked requests.

```text
Error: Content blocked: /; rm -rf/
```

**Fix**:
- Don't include `;`, `|`, `&&`, or `$()` in inputs
- These are blocked to prevent injection

## Limitations

| Limitation Description |
|-----------|-------------|
| GitHub rate limits 5,000/hour authenticated |
| File size GitHub max 100MB per file |
| Repo size Free tier: 1GB max |
| Private repos Must have GitHub account |

## Related

- [Configuration](/vant/reference/config) - Config settings
- [Architecture](/vant/essential/architecture) - System design