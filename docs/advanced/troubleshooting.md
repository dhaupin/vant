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

### Config not found

`vant health` reports:

```text
config.ini not found (run `vant init` to write it)
```

Run the first-run wizard (`vant init`) or the config-only wizard (`vant setup`).

### GitHub connection failed

`vant sync` refuses with:

```text
Sync is not configured - missing GITHUB_REPO (the brain repo, e.g. you/your-brain) and GITHUB_TOKEN (repo scope).
```

Check:
- `GITHUB_TOKEN` is exported or in a `0600` `.env` (the `vant` CLI loads `.env` automatically; exported values win)
- `GITHUB_REPO` in `config.ini` names a repository you can reach
- The network connection works

```bash
vant secret info github
grep '^GITHUB_REPO=' config.ini
curl -sS -o /dev/null -w '%{http_code}\n' https://api.github.com
vant sync --status
```

## Sync Issues

### Diverged branch

`vant sync --pull` is fast-forward only and refuses divergence:

```text
[Sync] REFUSED: '<branch>' and origin/<branch> have diverged; refusing to rewrite history.
```

Resolve:
- Fetch and inspect the branch (`git fetch origin`, `git status`)
- Resolve the divergence with Git (`git merge origin/<branch>` or `git rebase origin/<branch>`)
- If a sealed brain file conflicts, do not hand-edit the ciphertext: read it with `vant onboard read <file>`, rewrite it through `memory.learn` or `brain.writeTo`, then commit
- `vant sync --push`

### Rate limit exceeded

GitHub errors carry code `GITHUB_RATE_LIMIT`:

```text
The upstream rate limit is reached. Retry later.
```

Wait for the reset (usually one hour) or reduce sync frequency. Check the remaining budget:

```bash
curl -sS -H "Authorization: Bearer $GITHUB_TOKEN" https://api.github.com/rate_limit
```

## Brain Issues

### Brain not loading

The error is `Brain not found` (code `BRAIN_NOT_FOUND` or `BRAIN_LOAD_FAIL`).

**Fix**:
1. Check the active brain (`vant brain current`, `vant brain list`) and that its directory under `models/private/<brain>/` or `models/public/<brain>/` exists (and run `vant migrate --status` on an old tree)
2. Verify brain files are valid markdown
3. Run `vant validate --check` and `vant health`

### Memory lost

**Fix**:
1. Check backups or Horcrux images for private brain files; private files are gitignored by default. List them with `vant backup list` and `vant storage snapshots`, then restore with `vant storage restore <id>` or `vant backup restore <file>`
2. Check the remote history for tracked public files, then `vant sync --pull` to restore

## Node Issues

### MCP not responding

**Fix**:
1. Check port `VANT_MCP_PORT` (default 3457) is not in use
2. Start or restart the MCP server (`vant mcp`) and probe it: `curl -sS http://127.0.0.1:3457/mcp/tools`

### Connection refused

**Fix**:
1. Verify the node is running and its port is listening: `vant health`, then `curl -sS http://127.0.0.1:3457/mcp/tools` for the MCP door
2. Check firewall rules

## Common Commands

```bash
vant health          # Diagnose issues
vant health --quiet  # Accepted; the report is already terse
vant rate            # Check Vant's local QoS rate limiter
vant update          # Check for updates (prints a warning when network access is off)
```

## Advanced Issues

### Network timeouts

Provider calls fail with code `NETWORK_TIMEOUT`:

```text
Provider API request timed out after 15000ms
```

**Fix**:
- Set `VANT_HTTP_TIMEOUT_MS` (default 15000) or `VANT_GIT_TIMEOUT_MS` (default 60000) for HTTP and git timeouts, for example `export VANT_HTTP_TIMEOUT_MS=30000`
- `POLLING_INTERVAL` is a template default with no current runtime reader. Use `vant watch --interval <seconds>` for watch polling. `vant node` starts polling with `--enable-polling` (or `-P`) plus either `VANT_AGREE_AUTO_SYNC=true` or typing `AGREE` when prompted; `--poll-interval <sec>` sets the interval.
- Check firewall and network settings

### Large brain

**Symptoms**: Slow loads, sync timeouts

**Fix**:
- Split the brain into categories
- Use git LFS for large files
- Archive old lessons, and list prunable files first with `vant prune --list`

### Git corruption

```text
Error: fatal: unsafe repository
```

**Fix**:
```bash
git config --global --add safe.directory /path/to/repo
```

### Permission denied

```text
Error: Permission denied (publickey)
```

**Fix**:
- Use HTTPS with a token (recommended): `git remote set-url origin https://github.com/user/repo.git`
- Or add an SSH key: `git remote set-url origin git@github.com:user/repo.git`

### Token expired

Token checks return `invalid_or_expired`; guest tokens return `invalid, expired, or revoked guest token`.

**Fix**:
- Generate a new token: https://github.com/settings/tokens
- Put it in `.env` (mode 0600) or export it; the `vant` CLI loads `.env` automatically
- Check what Vant sees with `vant secret info github`, then verify sync with `vant sync --status`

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

```text
Path blocked: Path traversal detected (in <field>)
```

**Fix**:
- Use paths within the project
- Do not use `../` in file parameters

### Blocked: Script/XSS

```text
Content blocked (prose lane): <pattern>
```

**Fix**:
- Don't include `<script>`, `javascript:`, or `on*=` payloads in inputs
- Quote or escape HTML in code examples; the prose lane still blocks executable markup

### Blocked: Shell Commands

```text
Content blocked: /\brm\s+-rf\b/i
```

**Fix**:
- Keep shell syntax out of structured fields (keys, paths, tool arguments).
- Ordinary prose such as `;`, `|`, and `&&` is allowed in memory notes. Real payload shapes such as `$(...)`, `rm -rf`, `<script>`, and `curl ... | bash` are still blocked in the prose lane.

## Limitations

| Limit |
|-------|
| GitHub rate limits 5,000/hour authenticated |
| File size GitHub max 100MB per file |
| Repo size Free tier: 1GB max |
| Private repos Must have GitHub account |

## Related

- [Configuration](/vant/reference/config) - Config settings
- [Architecture](/vant/essential/architecture) - System design