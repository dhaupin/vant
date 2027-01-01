# Boot Directory

The npm package ships no horcrux stones here: this directory contains only this README. A fresh install starts with no boot stone. To get one, create your own with `vant horcrux create`, or fetch a stone from a checkout or backup and restore it with `vant horcrux restore <path> <password>`.

## Search hygiene (prime #100)

Stones are ONE huge line (~800 KB+) of base64 ciphertext: never grep them — a single common-word match echoes the entire wall and starves the result budget. A repo-root `.ignore` (checked in) already hides `models/public/*/boot/*.svg` and `horcrux/*.svg` from ripgrep-family search tools while git keeps tracking them. Humans and agents: use `vant horcrux inspect <stone> <password>` — it reports brains, agents, islands, corpus, escrow, and teams counts without echoing a byte of ciphertext. When creating a stone OUTSIDE those paths, add its glob to `.ignore` (horcrux create now prints a hint if you forget).

## Horcrux Files

When a boot stone is present in a brain's `boot/` directory:

| File | Description |
|------|-------------|
| `*-p_*.svg` | Public brain - password in filename (`p_`), can be loaded by anyone |
| `*-*.svg` | Private/dev brain - password required |

### Loading Brains

- Files with `p_` in name are public - loadable by anyone
- Other files require password - typically Vant dev agents
- On first boot, the system loads a boot stone only when one is present in a brain's `boot/` directory. A fresh npm install has none and boots in amnesia until you create or restore one.

## For New Agents

If you're a fresh agent booting with this brain:
- Your identity is in `../identity.md`
- Your values are in `../love.md`, `../boundaries.md`
- Your operation is in `../runtime.md`, `../bootstrap.md`

## Boot stones

The demo boot stones stay in the git repository, not the npm package. A fresh install has only this README. Create your own stone with `vant horcrux create`, or fetch one from the checkout or a backup, then restore it:

`vant horcrux restore <path-to-stone> <password>`

Welcome. Let's build something.
