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
- Check `GITHUB_TOKEN` is exported in your shell (Vant does not auto-load `.env`)
- Verify `GITHUB_REPO` in `config.ini` exists and is accessible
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
- Fetch and inspect the branch (`git fetch origin`, `git status`); `vant sync --pull` is fast-forward only and refuses divergence
- Merge or rebase manually in brain files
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
1. Check the active brain directory under `models/private/<brain>/` or `models/public/<brain>/` exists (and run `vant migrate --status` on an old tree)
2. Verify brain files are valid markdown
3. Run `vant health`

### Memory lost

**Fix**:
1. Check backups or Horcrux images for private brain files; private files are gitignored by default
2. Check the remote history for tracked public files, then `vant sync --pull` to restore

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
vant rate          # Check Vant's local QoS rate limiter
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
- Set `VANT_HTTP_TIMEOUT_MS` (default 15000) or `VANT_GIT_TIMEOUT_MS` (default 60000) for HTTP and git timeouts
- `POLLING_INTERVAL` is a template default with no current runtime reader. Use `vant watch --interval <seconds>` for watch polling. `vant node` starts polling with `--enable-polling` (or `-P`) plus either `VANT_AGREE_AUTO_SYNC=true` or typing `AGREE` when prompted; `--poll-interval <sec>` sets the interval.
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
- Update `.env`, then export the new token in your shell (Vant does not auto-load `.env`)

## VAF Blocked Input

VAF (Vant Application Firewall) may block legitimate input:

### Allowed: Newlines in memory prose
Memory prose can contain newlines. The brain write chain (`memory.learn`, `brain.write`, and the MCP memory tools) sends content through VAF's prose lane, so markdown notes are accepted. Structured fields such as keys, paths, and tool arguments still use the strict lane.

A path-shaped key still fails:

```text
Error: Path blocked: ... (in key)
```

**Fix**:
- Keep prose in `content`; keep path syntax out of the category and filename key.
- Read the refusal text: it names the field and the rule that fired.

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
Error: Content blocked (prose lane): /<script>/
```

**Fix**:
- Don't include `<script>`, `javascript:`, or `on*=` payloads in inputs
- Quote or escape HTML in code examples; the prose lane still blocks executable markup

### Blocked: Shell Commands
Handle blocked requests.

```text
Error: Content blocked: /rm -rf/
```

**Fix**:
- Keep shell syntax out of structured fields (keys, paths, tool arguments).
- Ordinary prose such as `;`, `|`, and `&&` is allowed in memory notes. Real payload shapes such as `$(...)`, `rm -rf`, `<script>`, and `curl ... | bash` are still blocked in the prose lane.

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