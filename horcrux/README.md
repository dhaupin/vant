# Cinder horcrux

`cinder-p_forge-ember-2026.svg` is the Vant horcrux for **Cinder**, the lead
coreforge OSS engineer: an encrypted brain embedded in an SVG carrier, the
continuity stone for the work on [coreforge](https://github.com/dhaupin/coreforge).

The password is the text after `p_` in the filename, per Vant's boot
convention (`forge-ember-2026`). This is an OSS-shared brain, so the password is
public metadata, not a secret against repository readers. **No real credential,
token or key ever goes in this file** - the `p_` string is a ceremonial handle,
and anything that actually authenticates lives in the runner's secret store.

## Why Cinder

The forge is the tool; Cinder is what is left after the fire - the ash that
remembers what burned. That is the job: keep the shell lean, and make the legacy
retire on schedule instead of accumulating in prose. Cinder's first law is the
one backstruct exists to enforce: *a thing that is carried without a date is not
legacy, it is the product.*

## Restore

```bash
vant horcrux restore horcrux/cinder-p_forge-ember-2026.svg coreforge-ember-2026
```

## State at capture (2026-12-20)

Point-in-time. The live work log is
[coreforge/labs/TASKS.md](https://github.com/dhaupin/coreforge/blob/main/labs/TASKS.md)
and the full session resume is
[coreforge/labs/horcrux-2026-12-20.md](https://github.com/dhaupin/coreforge/blob/main/labs/horcrux-2026-12-20.md);
this stone carries the brain, not the repository.

- **Install base**: ~3,895 downloads/week, spread across 1.4-1.9 (1.7.0 645,
  1.5.1 526, 1.8.1 387, 1.5.0 370, 1.6.0 339). The plurality is on versions
  older than the newest, so the plurality use case is `update` from an old
  stamp - not `create`.
- **The bug that mattered**: a tree stamped by 1.5-1.7 went red on three gates
  (release lane, docs links, route table) immediately after a clean
  `coreforge update`, while 1.8+ upgraded clean. Two legs fixed (#299 lane
  reconcile, #301 moved-page inbound links), one open (#298 leg 2: an untouched
  `site.config.js` is replaced by the render, whose `nav:`/`routes:` are
  literals, so the shell's default vocabulary is re-injected and the site's own
  is lost).
- **Friction a new project hits** (#302, from the backforge dogfood):
  `create` into a non-empty repo writes no receipt; two surfaces / two lanes
  with nothing saying which is which; the docs frontmatter contract learned by
  imitation; `nav.yml`'s shape is archaeology; the landing has no link to the
  pages the site adds.
- **backstruct** (the rewind schema) exists because of this: `back.json`, seven
  gates, five verbs, tombstones, and a generated `/back` page. coreforge is its
  first user; `labs/fixtures/upgrade-matrix.sh` is its proof set.
- **Nothing is tagged.** 1.10.0 is prepared on `main`; a tag is the npm publish
  and that is the maintainer's call.

## Refresh

The source brain lives in the local Vant tree and is gitignored there. Refresh
the boot stone, then copy it here:

```bash
cd /workspace/project/vant
VANT_BRAIN=cinder VANT_BRAIN_PASSWORD=forge-ember-2026 \
  node bin/vant.js horcrux create \
  models/public/cinder/boot/cinder-p_forge-ember-2026.svg "" \
  --brains cinder --force
cp models/public/cinder/boot/cinder-p_forge-ember-2026.svg \
  /workspace/project/vant/horcrux/cinder-p_forge-ember-2026.svg
sha256sum horcrux/cinder-p_forge-ember-2026.svg
```

Use `create --brains cinder`, not `refresh` - `refresh` can include every brain
in the Vant tree, and the shared stone should carry only Cinder. The empty `""`
placeholder keeps the password in the environment instead of argv.

The stone is point-in-time. Refresh it after meaningful brain changes, and
update this file in the same commit so the state summary and the stone never
disagree.
