---
version: 0.8.6
permalink: /operations/docker-hardening
layout: default
title: Docker Hardening
nav_order: 71
description: The container's runtime posture - a read-only root, no capabilities, no new privileges, and the exact writable paths the brain needs, each one derived from the code that writes it.
---

{% raw %}

# Docker Hardening

> The image already runs as a non-root user (`vant`) on a digest-pinned base. This page covers the rest of the runtime posture: what must stay writable, what can be removed, and how to verify the result on a real host.

The compose override ships as `docker-compose.hardened.yml`. Layer it on the base file:

```bash
docker compose -f docker-compose.yml -f docker-compose.hardened.yml up -d
```

Or, without compose:

```bash
docker run -d --name vant \
  --read-only \
  --cap-drop=ALL \
  --security-opt no-new-privileges:true \
  --tmpfs /tmp:rw,noexec,nosuid,size=256m \
  -v vant-models:/app/models \
  -p 127.0.0.1:3456:3456 -p 127.0.0.1:3457:3457 \
  dhaupin/vant:latest
```

## The writable path census

Every path below comes from code that writes it. The `vant-models` volume covers everything under `/app/models`; anything outside it must be a mount or a `/tmp` tmpfs, or the container fails on a read-only root. That is the point: a new write path outside the volume becomes a crash in a test, not a silent image layer.

| Path | Who writes it | Covered by |
|------|---------------|------------|
| `/app/models/private/<brain>/**` | brain files (`lib/brain.js` -> `primitives.atomicWriteFile`), the file store (`VANT_STORAGE_PATH`, default `models/private`, `lib/config.js`), and the infrastructure dirs in `lib/boot.js` (`state`, `orgchart`, `bus`, `boot`, `stream`, `sessions`, `tmp`, `cache`) | `vant-models` volume |
| `/app/models/private/<brain>/.locks/` | mutex lock files for the brain, habitat, and escrow (`lib/lock.js` `LOCK_DIR`, `lib/habitat.js`, `lib/escrow.js`) | `vant-models` volume |
| `/app/models/private/.locks/.lock-<brain>.json` | the authorization lease root one level above the per-brain dirs (`lib/brain-lock.js` `LOCK_DIR`) | `vant-models` volume |
| `/app/models/.locks-global/` | the install lock (`lib/install-lock.js`) and repo-scoped mutex files (`lib/lock.js` `pathForGlobal`) | `vant-models` volume |
| `/app/models/state.json` | the brain stack pointer and receipts (`lib/brain.js`) | `vant-models` volume |
| `/app/models/tmp-space/{workspace,shared}` | the tmp spaces (`lib/tmp.js` `_getPath()`, anchored at the brain storage base; `shared` is the handoff area) | `vant-models` volume |
| `/app/models/backup/` | scheduled and piggyback backup artifacts (`lib/backup.js`) | `vant-models` volume |
| `/app/models/audit-rotate/` | rotated audit ledger archives (`lib/audit.js`) | `vant-models` volume |
| `/tmp/vant-events/` | the event spool (`lib/event.js`) | tmpfs `/tmp` |
| `/tmp/vant-rust-*` | connector scratch dirs (`lib/connectors/rust.js`, prefixes `vant-rust-eval-` and `vant-rust-run-`) | tmpfs `/tmp` |
| `/tmp/vant-horcrux-*.svg` | the boot render (`bin/boot.js`) | tmpfs `/tmp` |

`/app/models/public/**` ships inside the image as the OS template. A runtime write lands in the volume, so it needs no extra mount.

Nothing else is written: the runtime does not need `/app` itself, `/root`, `/home`, or a package cache. `npm ci` runs at build time only; the image needs no writable `node_modules` after that.

## What each flag addresses

| Flag | Threat it answers | Cost |
|------|-------------------|------|
| `--read-only` | a write that persists into the next container, and unreviewed image-layer drift | every write path must be listed above |
| `--cap-drop=ALL` | capability escalation from a non-root process (file ownership, `CAP_KILL` scope, raw sockets) | none for this runtime: the bind ports are above 1024 |
| `no-new-privileges:true` | a setuid binary raising the process above the `vant` uid | none |
| `--tmpfs /tmp:...,noexec,nosuid` | a dropped payload executed from `/tmp`, or `/tmp` filling disk or RAM | temp files cannot be executed; the runtime does not need that |
| `init: true` | orphaned children of the long-running `vant all` process | one tiny PID 1 (tini) per container |

## What this page does not claim

- **No custom seccomp profile ships.** Docker's default profile is the maintained baseline. A hand-trimmed Node allow-list nobody has run against this image breaks a release and then gets relaxed to `unconfined`, which is worse than the default. A host that needs a stricter profile passes `--security-opt seccomp=<file>` and runs the check below first.
- **No `pids_limit` is set.** The runtime forks for shell, git, and connectors, so a low limit breaks `vant shell` before it limits an attacker. A host that does not use those verbs can add `pids_limit: 256`.
- **No attestation or signature claim is made here.** Image signing and provenance live in the Docker workflow; this page only describes the runtime flags.

## Check it on a real host

The CI `verify` job in `.github/workflows/docker.yml` boots the image under these flags on every pull request, on pushes to `axolotl` and `staging`, and on a manual workflow dispatch. To repeat the check after a release, run:

```bash
# 1. The container comes up healthy under the flags.
docker run -d --name vant-hardened \
  --read-only --cap-drop=ALL --security-opt no-new-privileges:true \
  --tmpfs /tmp:rw,noexec,nosuid,size=256m \
  -v vant-models:/app/models -p 127.0.0.1:3456:3456 dhaupin/vant:latest
docker exec vant-hardened node -e \
  "require('http').get('http://127.0.0.1:3456/health', r => process.exit(r.statusCode === 200 ? 0 : 1))"

# 2. The brain persists and the root is still read-only.
docker exec vant-hardened node bin/vant.js remember hardening-proof "the volume writes"
docker restart vant-hardened && docker exec vant-hardened node bin/vant.js remember hardening-proof

# 3. The root filesystem refuses a write (this must fail).
docker exec vant-hardened sh -c 'touch /app/nope' || echo "root is read-only, as intended"

# 4. The container holds no capabilities.
docker inspect -f '{{.HostConfig.CapDrop}} {{.HostConfig.ReadonlyRootfs}}' vant-hardened

# 5. The event spool and connector scratch dirs work (they are the /tmp users).
docker exec vant-hardened node bin/vant.js events tail --max 5
```

Step 3 is the honest one: if `touch` succeeds, the root is not read-only and the rest is decoration.

## The CI boot check

`tests/docker-hardening.test.js` pins the flags above, but a declared flag cannot prove the image starts. The `verify` job in `.github/workflows/docker.yml` boots the image under the same flags and asserts four things:

1. `/health` answers 200 on 3456 while the root is read-only.
2. `touch /app/.read-only-proof` inside the container fails, so the root really is read-only.
3. A write to `/app/models` succeeds and reaches the host directory.
4. `docker inspect` reports `ReadonlyRootfs: true` and `CapDrop: [ALL]`.

The job also waits 10 seconds after the probe and fails if the container has exited. The runtime writes state after it starts serving. A crash after `/health` is a failed boot, not a pass.

Two steps make the boot work. Earlier attempts found both the hard way:

- **Seed the brain tree.** An empty volume at `/app/models` hides the image's own tree (`models/public`, `state.json`), so the runtime starts brainless. The job copies `/app/models` out of the image into a host directory, then mounts that directory.
- **Own the mount.** The process runs as the image's non-root user (`vant`). A host directory owned by the CI runner refuses the first brain write. The job reads the uid and gid from the image and chowns the seed directory to them.

When the job fails, read the `::error` annotation on the run first. It carries the last 40 lines of the container log, so the red run names the write that failed instead of only the timeout.

## Run it yourself

The same recipe on a machine with docker:

```bash
docker build -t vant-ci .
docker create --name vant-seed vant-ci
docker cp vant-seed:/app/models/. /tmp/models-seed/
docker rm vant-seed
docker run -d --name vant-h --read-only --cap-drop=ALL \
  --security-opt no-new-privileges:true --tmpfs /tmp:rw,noexec,nosuid,size=256m \
  -v /tmp/models-seed:/app/models -p 127.0.0.1:3456:3456 vant-ci
docker logs vant-h
```

`/health` answers 200 on 3456 under `node bin/vant.js all` on a normal filesystem (checked on this tree). So a container failure is in the posture, not the route. Likely causes, none proven: the mounted directory is owned by the runner while the process runs as the image's non-root user, or the runtime writes outside `/app/models` and `/tmp` and meets the read-only root. Report the log line that names it.

{% endraw %}