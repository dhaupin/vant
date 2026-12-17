---
version: 0.8.6
permalink: /getting-started/install
layout: default
title: Installation
description: Install Vant every way it ships - the canon source path, the Docker posture, and the honest limits of each.
nav_order: 13
---
# Installation

Get Vant up and running in minutes. Choose your preferred method:

| Method | Best For | Time | Requirements |
|--------|----------|------|--------------|
| [From Source](#from-source) | Quick setup | 5 min | Node.js 20.19+ (below 27), Git |
| [Docker](#docker) | Production | 1 min | Docker |
| [AI Agent](#ai-agent-setup) | Self-setup | 2 min | GitHub token |

---

## From Source

Vant is not on npm - the `vant` package there is an unrelated Vue UI library. Install from the repo:

```bash
# Clone and install
git clone https://github.com/dhaupin/vant.git
cd vant
npm ci

# Optional: put the `vant` command on your PATH
npm link

# Verify installation
vant --version

# Run first-run setup (or `vant setup` for the interactive wizard)
vant init
```

### Requirements
- Node.js 20.19 or higher, below 27 (see the support policy below)
- npm (comes with Node.js)
- Git

### Node.js support policy

`engines.node` is the admission range: `>=20.19.0 <27.0.0`. The CI matrix runs the floor, the LTS lines this tree supports, and the tested ceiling: job `floor` on 20.19, jobs `ci` and `sweep` on 22, jobs `ceiling` and `ceiling-wall` on 26 (`.github/workflows/test.yml`).

| Line | Upstream status | End of life | This tree |
|------|-----------------|-------------|-----------|
| 20.x | End-of-Life | 2026-04-30 | Admitted as a compatibility floor. Upstream ships no security fixes for it, so it is not a supported line. |
| 21.x | End-of-Life | 2024-06-01 | Never supported (odd, non-LTS). |
| 22.x | Maintenance LTS | 2027-04-30 | Supported and tested. |
| 23.x | End-of-Life | 2025-06-01 | Never supported (odd, non-LTS). |
| 24.x | Maintenance LTS | 2028-04-30 | Supported and tested. |
| 25.x | End-of-Life | 2026-06-01 | Never supported (odd, non-LTS). |
| 26.x | Active LTS | 2029-04-30 | Supported; the tested ceiling. |

A newer major is a warning, not a refusal: `vant doctor` prints one `node:` line saying which line you are on and whether this tree has tested it. Only a version below the floor fails that line. The floor moves in a release note, and the `floor` CI job moves with it. Dates follow the [Node.js release schedule](https://nodejs.org/en/about/previous-releases).

### Check Node Version

Check your Node version:

```bash
node --version
# Should be v20.19.x or higher, below v27
```

If you need to install Node.js, [download it here](https://nodejs.org/) or use a version manager:

```bash
# Using nvm (macOS/Linux)
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.39.0/install.sh | bash
nvm install 22
nvm use 22

# Using nvm-windows
winget install nvm
nvm install 22
nvm use 22
```

---

### Update Later

```bash
cd vant
git pull origin main
npm ci
```

---

## Docker

### Quick Start
```bash
# Pull the image
docker pull dhaupin/vant

# Run the default all-mode image (MCP 3457 + REST 3456)
docker run -d --name vant \
  -p 127.0.0.1:3456:3456 -p 127.0.0.1:3457:3457 \
  -e GITHUB_TOKEN=your_token \
  -e GITHUB_REPO=owner/repo \
  -v vant-models:/app/models \
  dhaupin/vant
```

### With Config File (sync target only)
```bash
# vant setup writes config.ini (repo/branch/stegoframe record).
# The one thing the runtime reads from it is GITHUB_REPO for
# `vant sync` (bin/sync.js). Everything else is env vars:
cp config.example.ini config.ini
cp .env.example .env   # then put GITHUB_TOKEN in .env (never in config.ini)

# Mount config and brain (the image default command is `node bin/vant.js all`)
docker run -d --name vant \
  -p 127.0.0.1:3456:3456 -p 127.0.0.1:3457:3457 \
  --env-file .env \
  -v $(pwd)/config.ini:/app/config.ini \
  -v $(pwd)/models:/app/models \
  dhaupin/vant
```

### Docker Compose
The repo ships a compose file with the app runtime and an optional Telegram bot:

```yaml
services:
  app:
    image: dhaupin/vant
    ports:
      - "127.0.0.1:3456:3456"
      - "127.0.0.1:3457:3457"
    environment:
      - GITHUB_TOKEN=${GITHUB_TOKEN}
      - GITHUB_REPO=${GITHUB_REPO}
    volumes:
      - vant-models:/app/models
    restart: unless-stopped
volumes:
  vant-models:
```

```bash
# Start
docker compose up -d

# View logs
docker compose logs -f

# Stop
docker compose down
```

### Build Locally
```bash
# Clone and build
git clone https://github.com/dhaupin/vant.git
cd vant
docker build -t my-vant .

# Run
docker run -d --name vant -p 127.0.0.1:3456:3456 -p 127.0.0.1:3457:3457 \
  -e GITHUB_TOKEN=xxx my-vant
```

---

## AI Agent Setup

For AI agents that need to self-configure:

```bash
# Set required environment variables
export GITHUB_TOKEN=ghp_xxxxxxxxxxxx
export GITHUB_REPO=your-username/your-brain-repo

# Clone, configure, start
git clone https://github.com/dhaupin/vant.git && cd vant
npm ci
node bin/vant.js start
```

The exported variables above are what sync needs (`GITHUB_TOKEN`, `GITHUB_REPO`); `vant health` verifies them.

### One-Click Setup Prompt

For AI agents, copy this prompt to set up Vant automatically:

```markdown
### Vant Setup

Set up Vant (https://github.com/dhaupin/vant) as my persistent brain.

Steps to run:
- Clone: git clone https://github.com/dhaupin/vant.git && cd vant
- Configure: cp config.example.ini config.ini && cp .env.example .env
- Edit config.ini with GITHUB_REPO=your-username/your-repo (this is what
  `vant sync` reads - the one runtime consumer; other settings go in .env)
- Add GITHUB_TOKEN to .env
- Test: node bin/vant.js qc
- Start: node bin/vant.js start
```

### Environment Variables

| Variable | Required | Description |
|----------|----------|-------------|
| `GITHUB_TOKEN` | For sync | GitHub Personal Access Token |
| `GITHUB_REPO` | For sync | Brain repository (owner/name) |
| `GITHUB_BRANCH` | No | Branch name (default: main) |
| `VANT_AGENT_ID` | No | Agent identifier for multi-agent |

### For AI Agents (Quick Prompt)

Give this to your AI agent to self-configure:

> "Set up Vant (https://github.com/dhaupin/vant) as my persistent brain. Clone the repo, configure it with GITHUB_REPO and GITHUB_TOKEN, then run `vant start` to begin."

See also: [Quick Start](/vant/getting-started/quick-start)

---

## Verify Installation

After installation, verify everything works:

```bash
# Check version
vant --version

# Run health check
vant health

# Load brain
vant load

# Test sync
vant sync
```

You should see `vant --version` print `Vant v0.8.6`, `vant health` report each layer (config, brain, security, sync), and `vant load` confirm the brain files loaded.

---

## Troubleshooting

### "vant: command not found"

Vant is not an npm package (the npm `vant` is an unrelated Vue UI library). From the repo, use:

```bash
node bin/vant.js --version
```

Or put the command on your PATH once:

```bash
npm link
vant --version
```

### "EACCES permission denied"
```bash
# Fix npm permissions
mkdir ~/.npm-global
npm config set prefix '~/.npm-global'
export PATH=~/.npm-global/bin:$PATH

# Or use nvm
nvm install 22
nvm use 22
npm link
```

### "Node version too old"
```bash
# Update Node.js (22 is the tested LTS line; 20.19 is the floor)
# macOS/Linux
nvm install 22
nvm use 22

# Windows
winget install nvm
nvm install 22
nvm use 22
```

### "GitHub connection failed"
1. Verify `GITHUB_TOKEN` is valid
2. Check token has `repo` scope
3. Verify `GITHUB_REPO` exists and is accessible
4. Run `vant health` for diagnostics

### Docker Issues
```bash
# Clean up and retry
docker system prune -a
docker pull dhaupin/vant

# Check if container starts
docker run --rm dhaupin/vant node bin/vant.js health
```

---

## Related

- [Quick Start](/vant/getting-started/quick-start) - Run your first commands
- [Configuration](/vant/reference/config) - Customize Vant
- [Build First Agent](/vant/getting-started/agent-onboarding) - Tutorial