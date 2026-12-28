---
version: 0.8.6
permalink: /getting-started/install
layout: default
title: Installation
description: Install Vant every way it ships - npm as vant-os, Docker Hub as dhaupin/vant, the source path, and the honest limits of each.
nav_order: 13
---
# Installation

Get Vant up and running in minutes. Choose your preferred method:

| Method | Best For | Time | Requirements |
|--------|----------|------|--------------|
| [From npm](#from-npm) | Quick setup | 1 min | Node.js 20.19+ (below 27), npm |
| [Docker](#docker) | Production | 1 min | Docker |
| [From Source](#from-source) | Development and pinned checkouts | 5 min | Node.js 20.19+ (below 27), npm, Git |
| [AI Agent](#ai-agent-setup) | Self-setup | 2 min | Node.js 20.19+ (below 27), npm (GitHub token for sync) |

---

## From npm

Install Vant from npm as [`vant-os`](https://www.npmjs.com/package/vant-os). The package installs the `vant` command. The npm package named `vant` is an unrelated Vue UI library; do not install that one.

```bash
npm install -g vant-os
vant --version    # prints 0.8.6
```

Update later with `npm install -g vant-os@latest`.

### Requirements
- Node.js 20.19 or higher, below 27 (see the support policy below)
- npm (comes with Node.js)

### Node.js support policy

`engines.node` is the admission range: `>=20.19.0 <27.0.0`. The CI matrix runs the floor, the LTS lines this tree supports, and the tested ceiling: job `floor` on 20.19, jobs `ci` and `sweep` on 22, jobs `ceiling` and `ceiling-wall` on 26 (`.github/workflows/test.yml`).

| Line | Upstream status | End of life | This tree |
|------|-----------------|-------------|-----------|
| 20.x | End-of-Life | 2026-04-30 | Admitted as a compatibility floor. Upstream ships no security fixes for it, so it is not a supported line. |
| 21.x | End-of-Life | 2024-06-01 | Never supported (odd, non-LTS). |
| 22.x | Maintenance LTS | 2027-04-30 | Supported and tested. |
| 23.x | End-of-Life | 2025-06-01 | Never supported (odd, non-LTS). |
| 24.x | Maintenance LTS | 2028-04-30 | Admitted by engines; not pinned in CI (CI tests 20.19, 22, and 26). |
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

## From Source

Clone the repo when you want to contribute or keep a pinned checkout. You also need Git.

```bash
# Clone and install
git clone https://github.com/dhaupin/vant.git
cd vant
npm ci

# Put the `vant` command on your PATH (skip this and use `node bin/vant.js` instead)
npm link

# Verify installation
vant --version

# Run the first-run wizard (or `vant setup` for the smaller config.ini wizard)
vant init
```

### Update Later

```bash
# npm install
npm install -g vant-os@latest

# source checkout
cd vant
git pull origin main
npm ci
```

---

## Docker

### Quick Start
```bash
# Pull the current release image (use :latest to follow main)
docker pull dhaupin/vant:0.8.6

# Run the default all-mode image (MCP 3457 + REST 3456)
# For sync, also mount config.ini with GITHUB_REPO set (see below).
docker run -d --name vant \
  -p 127.0.0.1:3456:3456 -p 127.0.0.1:3457:3457 \
  -e GITHUB_TOKEN=your_token \
  -v vant-models:/app/models \
  dhaupin/vant:0.8.6
```

`0.8.6` is built from the `v0.8.6` release tag. The Docker Hub repository is [dhaupin/vant](https://hub.docker.com/r/dhaupin/vant).

### With Config File (sync target only)
```bash
# vant init/setup writes config.ini (repo/branch; Stegoframe fields are stored only).
# The runtime reads GITHUB_REPO for `vant sync` (bin/sync.js) and
# MODEL_PATH for `vant load` (bin/load.js). Other settings come from the environment.
cp config.example.ini config.ini   # set GITHUB_REPO=owner/repo
install -m 600 .env.example .env   # put GITHUB_TOKEN here; mode 0600 lets the CLI load it

# Mount config and brain (the image default command is `node bin/vant.js all`)
docker run -d --name vant \
  -p 127.0.0.1:3456:3456 -p 127.0.0.1:3457:3457 \
  --env-file .env \
  -v $(pwd)/config.ini:/app/config.ini \
  -v $(pwd)/models:/app/models \
  dhaupin/vant:0.8.6
```

The `vant` CLI loads `.env` from the current directory automatically before each command except `vant init`, which loads it after writing. The file must be a regular `0600` file, not a symlink; variables already set in your shell win. Direct `node bin/<cmd>.js` runs and library imports do not load it (except `vant start` and `vant health`). Docker's `--env-file` injects the file into the container.

### Docker Compose
The app service in the repo compose file has this shape; the full file also adds container bind settings, a healthcheck, environment defaults, and an optional Telegram bot:

```yaml
services:
  app:
    image: dhaupin/vant
    ports:
      - "127.0.0.1:3456:3456"
      - "127.0.0.1:3457:3457"
    environment:
      - GITHUB_TOKEN=${GITHUB_TOKEN}
    volumes:
      - vant-models:/app/models
      - ./config.ini:/app/config.ini:ro
    restart: unless-stopped
volumes:
  vant-models:
```

The repo compose file sets `build: .` and `image: dhaupin/vant:latest`, so `docker compose up` builds the current checkout and tags it `:latest`; pull or set `image: dhaupin/vant:0.8.6` to run the published release. For sync, create `config.ini` with `GITHUB_REPO=owner/repo` before starting; the repo compose file also includes an optional Telegram bot.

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
# Set the sync token in the environment
export GITHUB_TOKEN=ghp_xxxxxxxxxxxx

# Install, configure, start
npm install -g vant-os
vant init --yes
# Set GITHUB_REPO=your-username/your-brain-repo in config.ini for sync
vant start
```

For sync, `GITHUB_REPO` belongs in `config.ini` and `GITHUB_TOKEN` must be exported or in a `0600` `.env`; `vant health` reports local config warnings, but it does not test GitHub connectivity.

### One-Click Setup Prompt

For AI agents, copy this prompt to set up Vant automatically:

```markdown
### Vant Setup

Set up Vant (https://github.com/dhaupin/vant) as my persistent brain.

Steps to run:
- Install: npm install -g vant-os
- Configure: vant init --yes (fresh install: config.ini, a 0600 .env with generated keys, VANT_STORAGE_ENCRYPT=required and VANT_AUDIT_HEAD_REQUIRE_DEDICATED=1 when the dedicated key is distinct, and the operator grant)
- Edit config.ini with GITHUB_REPO=your-username/your-repo (this is what
  `vant sync` reads; `vant load` also reads MODEL_PATH; other settings go in .env)
- Put GITHUB_TOKEN in .env (mode 0600) or export it; the `vant` CLI loads a
  0600 .env automatically. Docker can pass --env-file
- Test: vant qc
- Start: vant start
```

### Environment Variables

| Variable / key | Required | Description |
|----------------|----------|-------------|
| `GITHUB_TOKEN` | For sync | GitHub Personal Access Token; export it, or put it in a `0600` `.env` (the `vant` CLI loads it automatically) |
| `GITHUB_REPO` | For sync | Brain repository (owner/name), set in `config.ini` (not an environment variable for `vant sync`) |
| `VANT_AGENT_ID` | No | Agent identifier for multi-agent |

`vant sync` targets the current git branch unless you pass `--branch <name>`; the template's `GITHUB_BRANCH` field is not read by the runtime.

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

# Check git status for sync
vant sync --status
```

You should see `vant --version` print `0.8.6` (the exact semver, no prefix), `vant health` print one row per check (brain, config, environment, sandbox, locks, migration, debris, audit, and more), and `vant load` confirm the brain files loaded.

---

## Troubleshooting

### "vant: command not found"

Install the package with `npm install -g vant-os` (not the unrelated `vant` package). Check that your npm global bin directory is on PATH (`npm prefix -g`). From a source checkout, use:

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
1. Verify `GITHUB_TOKEN`: run `vant secret info github`, or check the value in a `0600` `.env` / shell export (the `vant` CLI loads `.env` automatically, and exported values win)
2. Check token has `repo` scope
3. Check `GITHUB_REPO` in `config.ini`: `grep '^GITHUB_REPO=' config.ini`, then confirm the repository exists and is accessible
4. Run `vant sync --status` for git state, and `vant health` for local config warnings

### Docker Issues
```bash
# Clean up and retry
docker system prune -a
docker pull dhaupin/vant:0.8.6

# Check if container starts
docker run --rm dhaupin/vant:0.8.6 node bin/vant.js health
```

---

## Related

- [Quick Start](/vant/getting-started/quick-start) - Run your first commands
- [Configuration](/vant/reference/config) - Customize Vant
- [Build First Agent](/vant/getting-started/agent-onboarding) - Tutorial