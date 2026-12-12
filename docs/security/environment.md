---
version: 0.8.6
permalink: /security/environment
layout: default
title: Environment & Limits
description: Environment and limits - every env var, its scope, and the tunables it overrides.
nav_order: 70
---

# Environment & Limits

> GitHub API usage, rate limits, environmental considerations. Updated: April 2025.

---
## GITHUB API USAGE
How Vant interacts with GitHub APIs.
### What Vant Uses
When configured with GitHub sync, Vant interacts with:

| API | Purpose | Method |
|-----|---------|--------|
| Repositories | Brain storage | GET, POST, PUT |
| Contents | File read/write | GET, PUT |
| Commits | Version history | GET, POST |
| Branches | Isolation | GET, POST |
| Git Data | Sync operations | GET, POST |
### Not Used
Vant does NOT use:
- Issues (for storage)
- Pull requests (as data)
- Wiki (as storage)
- Releases (for storage)
- Projects (as database)
### Rate Limits
**GitHub API has rate limits:**

| Plan | Requests/Hour | Burst |
|------|--------------|-------|
| Unauthenticated | 60 | 60 |
| Authenticated | 5,000 | 5,000 |
| GitHub Actions | 1,000 | 1,000 |
**Source:** [GitHub Rate Limits](https://docs.github.com/en/rest/about-rest-api/rate-limits-and-concurrency)
### Token Scopes
**Recommended minimal scopes:**
```text
repo
  - repo:status    (check)
  - repo_deployment (read)
```
**Avoid:**
- `admin:org`
- `delete_repo`
- `write:discussion` ---

## POLLING CONSIDERATIONS
Timing and rate limit details.

### GitHub.com ToS Prohibition

**Automated polling of GitHub.com is prohibited.** Self-hosted GitLab/Gitea is fine.

> "Using GitHub as a database or for purposes unrelated to source code management."
>, [GitHub Acceptable Use Policies](https://docs.github.com/en/github/site-policy/github-acceptable-use-policies)

### What This Means

| Allowed | Not Allowed |
|---------|------------|
| Manual sync (`vant sync`) | Polling every N seconds |
| `git clone/fetch` | Checking every minute |
| On-demand sync | Scheduled background sync |
| User-initiated | Automated by default |

### Vant's Approach

Vant defaults to:
- **Manual sync**, Run `vant sync` when you want
- **No polling**, Must explicitly opt-in
- **Opt-in warnings**, Clear GitHub ToS warnings
- **Two confirmations**, Env var OR stdin

---
## DATA CONSIDERATIONS
How your data is handled.
### What Gets Synced
**Your brain files:**
- Memory files (`models/private/*`)
- Configuration (non-secret)
- Settings **NOT synced:**
- `.env` files (gitignored)
- Tokens
- Local state
- Cache files
### Repository Size
**GitHub soft limit:** 1GB per repo **GitHub hard limit:** 2GB per repo **Best practices:**
- Keep brain files concise
- Don't commit binaries
- Use `.gitignore` See: [GitHub Large Files](https://docs.github.com/en/repositories/working-with-files/managing-large-files/about-large-files-on-github)
### Privacy
Your brain is:
- Stored on YOUR GitHub account
- Visible to who you share with
- Public or private - YOUR choice ---

## TOKEN SECURITY
Keeping your GitHub token safe.

### Best Practices

1. **Use Fine-Grained Tokens** - Created October 2022+ - Minimum permissions - Expiration dates

2. **Rotate Regularly** - Every 90 days - After suspicious activity - When leaving organization

3. **Never Commit** - Add `.env` to `.gitignore` - Don't paste in issues - Don't share in chat

4. **Use .env Files**
   ```bash
   # .env (gitignored)
   VANT_GITHUB_TOKEN=ghp_xxxx
   ```

### Token Exposure

**If exposed:**

1. **Immediate**: Revoke token - GitHub -> Settings -> Developer -> Tokens - Or: Settings -> Tokens (classic)

2. **Check Audit Log** - GitHub -> Settings -> Audit log - Look for suspicious activity

3. **Generate New** - Minimal scopes only - Set expiration

4. **Update Vant** - Update `.env` - Restart node

---
## SYSTEM REQUIREMENTS
What you need to run Vant.
### Minimum
| Resource | Requirement |
|----------|-------------|
| Node.js | 18+ |
| RAM | 512MB |
| Disk | 100MB |
| Git | 2.x |
### Recommended
| Resource | Requirement |
|----------|-------------|
| Node.js | 20+ |
| RAM | 1GB |
| Disk | 500MB |
| Git | 2.x |

### Dependencies

Vant's runtime dependencies (package.json):
- `yaml` - YAML parsing
- `jsqr` + `qrcode-generator` - the QR carrier lane

(CLI color is a zero-dependency ANSI face in `lib/theme.js` - there is no `chalk` package and no `js-yaml`. The HTTP/MCP servers are plain Node `http`
- there is no express, cli-progress, or inquirer.) ---

## NETWORK CONSIDERATIONS
Network requirements and behavior.

### Ports Used

| Port | Service |
|------|---------|
| 3457 | MCP server (default) |
| 3456 | HTTP server (default) |
| 443 | HTTPS (GitHub) |

### Firewall Rules

**For MCP server:**
```bash
# Allow local only
ufw allow from 127.0.0.1 port 3456

# Or specific IPs
ufw allow from 192.168.1.0/24 port 3456
```

### Proxy Support

Vant implements no proxy tunnel of its own. The proxy is the runtime's job.

On Node 24, start the process with the env-proxy flag and set the variable:
```bash
export NODE_USE_ENV_PROXY=1
export HTTPS_PROXY=http://proxy:8080
export VANT_CA_BUNDLE=/etc/vant/proxy-ca.pem   # the proxy's own CA
```

Without `NODE_USE_ENV_PROXY=1`, Node ignores `HTTPS_PROXY`: the connection goes
direct. Global `fetch()` is not covered even with the flag. Verification stays ON
through the tunnel; trust the proxy's CA instead of disabling it. Measured
details: [egress filter](/security/egress).

---
## ENVIRONMENT VARIABLES
Configuration via environment.
### Required
| Variable | Purpose |
|----------|---------|
| None | Works standalone |
### Optional
| Variable | Purpose |
|----------|---------|
| `VANT_GITHUB_TOKEN` | GitHub sync |
| `VANT_GITHUB_REPO` | Repository |
| `VANT_MCP_PORT` | MCP port |
| `VANT_AGREE_AUTO_SYNC` | Opt-in polling |
### Security
- Store in `.env` (gitignored)
- Never in code
- Never in logs ---

## ERROR HANDLING
How errors are managed.

### Common Errors

| Error | Cause | Fix |
|-------|-------|-----|
| `401` | Bad token | Regenerate token |
| `403` | No permission | Check scopes |
| `404` | No repo | Create or check |
| `429` | Rate limit | Wait, reduce sync |
| `500` | GitHub | Check status |

### Recovery

1. **Token issues**: Regenerate, update `.env`
2. **Rate limit**: Wait 1 hour, use manual sync
3. **GitHub down**: Use offline, wait
4. **Conflict**: Pull rebase or merge manually

---## LIMITATIONS Known limitations and workarounds.
### Vant Limitations
- Git-based sync for the brain files themselves (S3 backup is a separate CLI: `vant s3`)
- No multi-user auth on the CLI (MCP/REST have key auth: `VANT_MCP_API_KEY`, `VANT_SERVER_AUTH_REQUIRED`)
- Multi-brain exists (named brains per install) but one crew runtime per process
### GitHub Limitations
- Not a database
- Not for real-time apps
- Rate limited
- Can revoke access
### Alternative Backends
Future support (not implemented):
- GitLab
- Gitea
- Self-hosted Git
- File system only ---

## MONITORING
Tracking Vant health and activity.

### Local Monitoring
Monitor Vant health locally.

```bash
# Check resource usage
top
htop

# Check Node processes
ps aux | grep node

# Check disk usage
du -sh models/private/
```

### GitHub Monitoring

- **Tokens**: Settings -> Developer -> Tokens
- **Audit Log**: Settings -> Audit log
- **Usage**: Settings -> Repositories

---
## COMPLIANCE CHECKLIST
Before using Vant with GitHub:
- [ ] Read GitHub Terms
- [ ] Understood API rate limits
- [ ] Token created with minimal scopes
- [ ] Token has expiration
- [ ] `.env` in `.gitignore`
- [ ] Backup plan in place
- [ ] Understand manual sync
- [ ] No automated polling
- [ ] Privacy implications understood ---

## SEE ALSO

- [Terms](/vant/reference/legal) - Legal disclaimer
- [Privacy](/vant/security/privacy) - Privacy policy
- [GitHub API Docs](https://docs.github.com/en/rest) - Full API reference
- [GitHub ToS](https://docs.github.com/en/github/site-policy) - All policies

---

## Related

- [Config](/vant/reference/config) - config system architecture
- [Sandbox](/vant/security/sandbox) - accessing env inside sandbox