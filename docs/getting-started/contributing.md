---
version: 0.8.6
permalink: /getting-started/contributing
layout: default
title: Contributing
description: The canonical contributing guide - what the project accepts, how PRs and issues work, and the rules reviews enforce.
nav_order: 19
---

# Contributing to Vant

> Welcome! Here's how to help make Vant better.
>
> **Canonical source note:** this page is the ONE full contribution
> guide. The root [CONTRIBUTING.md](https://github.com/dhaupin/vant/blob/axolotl/CONTRIBUTING.md)
> is the short front door pointing here; do not grow the two back into
> divergent copies of each other.

## Code of Conduct

Be respectful. We're all here to build cool AI memory stuff together.

## Ways to Contribute
There are several ways to contribute to Vant.

### 1. Report Bugs

Open an issue with:
- What you expected
- What happened
- Steps to reproduce
- Your environment (Node version, OS, etc.)

### 2. Suggest Features

Open a discussion first:
- Describe the feature
- Why it's useful
- How it would work

### Good First Issues

Issues labeled `good first issue` (the repo's real label, with spaces) carry a contract: a reproduction and an acceptance test sit in the issue body, so you verify your fix the same way the project does. It is the same contract every vant fix follows - the fix ships with the test that proves it. Browse the current set on the [issues page](https://github.com/dhaupin/vant/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22).

### Triage Doors

Every kind of input has a real door, and the doors are checked against reality:

| Input | Door | What to include |
|-------|------|-----------------|
| Question or idea | [Discussions](https://github.com/dhaupin/vant/discussions) | What you tried, what you expected |
| Bug | [Issues](https://github.com/dhaupin/vant/issues) with the bug template | Expected, actual, reproduction, environment |
| Feature request | [Discussions](https://github.com/dhaupin/vant/discussions) first | The problem and proposed shape; becomes an issue once concrete |
| Security vulnerability | [Private advisory](https://github.com/dhaupin/vant/security/advisories/new) - never a public issue | Impact, reproduction, which surface |
| Documentation gap | [Issues](https://github.com/dhaupin/vant/issues) with the `documentation` label | The page, the claim, what reality says |

Common labels include `bug`, `documentation`, `enhancement`, `good first issue`, `help wanted`, `question`, `security`, and the lane and priority tags (`lane:*`, `priority:P1`, `priority:P2`, `priority:P3`). Browse the [labels page](https://github.com/dhaupin/vant/labels) for the current set. If a guide mentions a label that does not exist, that is a bug: the doors are part of the surface.

Security handling is credited and private per the project's [security policy](https://github.com/dhaupin/vant/blob/axolotl/.github/SECURITY.md); support routing lives in [SUPPORT.md](https://github.com/dhaupin/vant/blob/axolotl/.github/SUPPORT.md).

### 3. Write Code
Contribute code to the project.

```text
1. Fork the repo
2. Create a branch from axolotl: git checkout -b fix/your-fix axolotl
3. Make changes
4. Add tests if applicable
5. Commit: git commit -m 'fix: describe the change'
6. Push: git push origin fix/your-fix
7. Open a PR against axolotl (the dev branch)
```

### 4. Improve Docs

Docs live in `docs/`. Just edit and PR!

The docs gate chain runs on every docs change, so run it before you push:

```bash
# Style, links, frontmatter, language, and truthfulness checks
npm run lint:docs
```

The scripts live in `scripts/` and print one summary line when clean. Run one gate alone when iterating:

```bash
# Style check: fence languages, heading order, dashes, tables, whitespace
node scripts/check-docs-style.js

# Link check: every internal link resolves to a real page
node scripts/check-docs-links.js
```

Content rules in short:

- Plain hyphen in prose, never em or en dashes
- No emoji or decorative glyphs outside code fences and inline code
- Every opening code fence gets a language tag
- Pipe tables: every row starts and ends with `|`
- Version-specific claims (ports, paths, APIs) get checked against `lib/` and `bin/` before you commit

Release announcements follow the family convention when a version ships: one file per released version named `docs/discussions/announcing-vX.Y.Z.md`, drafted against a shipped version only. See the [crashtest convention](https://github.com/dhaupin/crashtest/blob/main/docs/discussions/index.md) for the format; posting mechanics belong in the discussion, not in the post.

### 5. Share

- Star the repo
- Write about Vant
- Help others in discussions

## Development Setup
Get your local development environment ready.

```bash
# Clone
git clone https://github.com/dhaupin/vant.git
cd vant

# Install deps (lockfile-pinned)
npm ci

# Build smoke checks
npm test

# Full test suite
node tests/run-all.js

# Run locally
node bin/vant.js start
```

## Coding Standards

- Use meaningful variable names
- Add comments for complex logic
- Keep functions small and focused
- Test edge cases

## Commit Messages

Format: `type: description` for human PRs; agent-crew work on `agent-<name>` branches uses the `agent-name: did thing X` pass format instead. The PR cadence gate accepts these prefixes: `agent-<name>:`, `fix:`, `chore:`, `deps:`, `docs:`, `test:`, `release:`, `promotion:`, and `revert:`. `feat:` and `refactor:` are not accepted by that gate; use `fix:`, `chore:`, or an `agent-<name>:` prefix.

Types:
- `fix`: Bug fix or behavioral change
- `chore`: Maintenance or cleanup
- `docs`: Documentation
- `test`: Adding tests
- `deps`: Dependency update

Examples:
```yaml
fix: Add multi-agent lock timeout
chore: Handle missing brain repo gracefully
docs: Update CLI reference
```

## PR Process

1. **Target `axolotl`** - Open pull requests against the dev branch, not `main`
2. **Open early** - Gets feedback quickly
3. **Keep small** - Smaller = faster to review
4. **Respond to feedback** - Iterate until merged

## Recognition

Contributors are visible in the GitHub contributor graph and release history. Thanks for making Vant better!

---

## Questions?

- Open a [GitHub Discussion](https://github.com/dhaupin/vant/discussions)
- Report a bug via [Issues](https://github.com/dhaupin/vant/issues)

---

## Related

- [GitHub Repo](https://github.com/dhaupin/vant)
- [Issues](https://github.com/dhaupin/vant/issues)
- [Discussions](https://github.com/dhaupin/vant/discussions)