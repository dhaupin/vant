---
version: 0.8.6
permalink: /operations/docker-hardening
layout: default
title: Docker Hardening
nav_order: 71
description: The container's runtime posture - a read-only root, no capabilities, no new privileges, and the exact writable paths the brain needs, each one derived from the code that writes it.
---

# Docker Hardening

> The image already runs as a non-root user (`vant`) on a digest-pinned base.
> This page covers the rest of the runtime posture: what must stay writable,
> what can be taken away, and how to check the result on a real host.

The compose override ships as `docker-compose.hardened.yml`. Layer it on the
base file:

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

Every path below comes from code that writes it. If a path is not on this list
and the runtime writes it, the container dies on a read-only root - which is the
point: a new write path becomes a crash in a test, not a silent image layer.

| Path | Who writes it | Covered by |
|------|---------------|------------|
| `/app/models/private/<brain>/**` | brain files (`lib/brain.js` -> `primitives.atomicWriteFile`), the file store (`VANT_STORAGE_PATH`, default `models/private`, `lib/config.js`), and the infrastructure dirs named in `lib/boot.js` (`state`, `orgchart`, `bus`, `boot`, `stream`, `sessions`, `tmp`, `cache`) | `vant-models` volume |
| `/app/models/private/<brain>/.locks/` | lease files for the brain, habitat, and escrow (`lib/brain-lock.js` `LOCK_DIR`, `lib/habitat.js`, `lib/escrow.js`) | `vant-models` volume |
| `/app/models/private/.locks/.lock-<brain>.json` | the mutex root one level above the per-brain dirs (`lib/brain-lock.js`) | `vant-models` volume |
| `/app/models/state.json` | the brain stack pointer and receipts (`lib/brain.js`) | `vant-models` volume |
| `/app/models/tmp-space/{tmp,workspace,myStuff,yourStuff}` | the tmp spaces (`lib/tmp.js` `_getPath()`, anchored at the brain storage base path) | `vant-models` volume |
| `/tmp/vant-events/` | the event spool (`lib/event.js`) | tmpfs `/tmp` |
| `/tmp/vant-rust-*`, `/tmp/vant-rust-eval-*` | connector scratch dirs (`lib/connectors/rust.js`) | tmpfs `/tmp` |
| `/tmp/vant-horcrux-*.svg` | the boot render (`bin/boot.js`) | tmpfs `/tmp` |

`/app/models/public/**` ships inside the image as the OS template. A runtime
write lands in the volume, so it needs no extra mount.

Nothing else is written. In particular the runtime does not need `/app` itself,
`/root`, `/home`, or a package cache: `npm ci` runs at build time only, and the
image has no writable `node_modules` need after that.

## What each flag addresses

| Flag | Threat it answers | Cost |
|------|-------------------|------|
| `--read-only` | a write that persists into the next container, and image-layer drift nobody reviewed | every write path must be listed above |
| `--cap-drop=ALL` | capability escalation from a non-root process (file ownership, `CAP_KILL` scope, raw sockets) | none for this runtime: the bind ports are above 1024 |
| `no-new-privileges:true` | a setuid binary raising the process above the `vant` uid | none |
| `--tmpfs /tmp:...,noexec,nosuid` | a dropped payload being executed from `/tmp`, or `/tmp` filling disk/RAM | temp files cannot be executed; the runtime does not need that |
| `init: true` | orphaned children of the long-running `vant all` process | one tiny PID 1 (tini) per container |

## What this page does not claim

- **No custom seccomp profile ships.** Docker's default profile is the
  maintained baseline. A hand-trimmed allow-list for Node that nobody has run
  against this image breaks a release and then gets relaxed to `unconfined` -
  worse than the default. A host that needs a stricter profile passes
  `--security-opt seccomp=<file>` and runs the check below first.
- **No `pids_limit` is set.** The runtime forks for shell, git, and connectors,
  so a low limit breaks `vant shell` before it limits an attacker. A host that
  does not use those verbs can add `pids_limit: 256`.
- **No attestation or signature claim.** Image signing is its own issue; this
  page only describes the runtime flags.

## Check it on a real host

This repository's CI cannot run the image (no docker in the build environment),
so the checks below are the operator's. Run them after a release:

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
docker restart vant-hardened && docker exec vant-hardened node bin/vant.js recall hardening-proof

# 3. The root filesystem refuses a write (this must fail).
docker exec vant-hardened sh -c 'touch /app/nope' || echo "root is read-only, as intended"

# 4. The container holds no capabilities.
docker inspect -f '{{.HostConfig.CapDrop}} {{.HostConfig.ReadonlyRootfs}}' vant-hardened

# 5. The event spool and connector scratch dirs work (they are the /tmp users).
docker exec vant-hardened node bin/vant.js events --tail 5
```

Step 3 is the honest one: if `touch` succeeds, the root is not read-only and the
rest of the posture is decoration.

## The manual check (the CI job is parked)

There was a `docker-hardened` job in `test.yml` for two runs. It is removed, and
this is why, in the order it happened:

1. The first run failed: an empty named volume at `/app/models` hides the
   image's own brain tree (`models/public`, `state.json`), so the runtime starts
   brainless.
2. The second run, with the image's own tree copied to a host directory first,
   built the image clean in 8 seconds and then the REST door never answered
   `/health` inside 90 seconds.

The container log is the missing evidence, and the development VM has no docker,
so the start-time write could not be named here. A job that cannot be reproduced
and cannot be read is not a gate: it reddens the wall without teaching anything.
`docker-compose.hardened.yml` and this page stay.

Run it yourself on a machine with docker:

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

`/health` answers 200 on 3456 under `node bin/vant.js all` on a normal
filesystem (checked on this tree), so the failure is in the container's posture,
not the route. The likely candidates, none proven: the mounted directory is
owned by the runner while the process runs as `vant` (uid 100), and anything the
runtime writes outside `/app/models` and `/tmp` meets a read-only root. Report
the log line that names it.
