---
version: 0.8.6
permalink: /operations/runbook-brain-corruption
layout: default
title: "Runbook: Corrupted Brain"
nav_order: 83
description: The disaster runbook for a corrupted brain - name the damage, grade a backup before applying it, and keep the evidence that says what changed.
---

# Disaster runbook: corrupted brain

> A brain that parses but lies is worse than one that refuses. Every step here reads before it writes, and the last step is the only one that changes the record of what the damage was.

## When this applies

Run this when any of these is true:

- `vant health` reports the `brain-integrity` check as `fail` with `DIVERGED` against `.brain-anchor.jsonl`. A `warn` on that check means no anchor is recorded yet.
- A brain file fails to parse, or `vant validate --check` refuses.
- `node scripts/brain-checksums.js verify` answers `changed`, `missing`, `extra` or `unchecked`.
- `vant health` reports `memory-integrity` as `fail` (corrupt or unreadable semantic memory store) or `state` as `fail` (a corrupt or unreadable live state row).
- A crash left `<file>.<uuid>` write temps behind; `vant health` names them under write debris.

`scripts/brain-checksums.js` has five answers: `ok` when everything matches, and these four divergence answers:

| Answer | What it means | The likely cause |
|---|---|---|
| `changed` | a file's bytes moved after the manifest was written | torn write, bad sector, half-finished restore |
| `missing` | a manifest row has no file | a lossy copy, a wrong snapshot, a delete |
| `extra` | a file the manifest never saw | a restore from a different tree, a stray write |
| `unchecked` | a path could not be read | permissions, or a directory where a file used to be |

`changed` is not proof of an attack. The manifest has no key behind it, so a coordinated rewrite looks clean. It proves the content differs from what was recorded, which is what you need to decide the next step.

## Do this, in order

1. **Freeze the writers.** Stop agents and any long-running process that writes the brain, then look at the lease:

   ```bash
   vant lock status
   ```

   A lease that exists but cannot be read is a WARN naming its state, never "the brain is free". Do not force-release it while the holder may still be alive.

2. **Name the damage, read-only.** Nothing in this step writes:

   ```bash
   vant health --json
   vant validate --check
   node scripts/brain-checksums.js verify models/private/<brain> --json
   ```

   `vant health --json` exits `1` when a check fails or cannot answer, and `0` when every check is `ok` or `warn`; a `warn` is a finding, not a break. `validate --check` exits `1` when the schema check fails and `0` otherwise; audit problems print under `[Audit]` but do not change its exit code. Exit `2` is a usage error.

3. **Copy the damaged tree aside before anything overwrites it.** A snapshot is one command and a byte copy is the fallback if storage itself is the thing that is broken:

   ```bash
   vant storage snapshot before-restore
   cp -a models/private/<brain> /tmp/brain-before-restore
   ```

   `vant storage snapshots` lists what exists, with the label and the time. A snapshot captures the `models` tree the active brain resolves to.

4. **Grade the backup you intend to use, before you apply it.** A backup is graded by restoring it, never by its file size:

   ```bash
   node scripts/verify-backup.js models/backup/latest.svg --password "$VANT_BRAIN_PASSWORD"
   vant backup validate models/backup/<artifact>
   ```

   `verify-backup.js` exits `0` only for `restorable`; `1` is a refusal and every `failures[]` entry names a code and a place. `vant backup validate` exits `1` on failure. A wrong or missing password is a refusal, never a pass.

5. **Choose the smallest restore that fixes the damage.** Prefer one file over one tree, and one tree over one install:

   | Damage | The smallest fix |
   |---|---|
   | one tracked public brain file | restore that file from git (`git checkout -- models/public/<brain>/<file>`) |
   | one file with no git copy | copy it back from the snapshot or `/tmp/brain-before-restore` |
   | a whole brain from a good snapshot | `vant storage restore <id>` (this restores the whole `models` tree - read the label first) |
   | a whole brain from a stone | `vant horcrux restore <path>` or `vant backup restore <file>` |
   | a corrupt semantic memory store or state row | run `vant health --sweep` (bad bytes move to `.corrupt-<ts>`), then retry the write or restore |

   `vant health --sweep` quarantines a corrupt memory store or state row as `.corrupt-<ts>` evidence. Do not delete a corrupt store by hand; the evidence says what was damaged.

   `vant storage restore` is the widest of these. It replaces the tree, including files that were fine, so take the snapshot in step 3 first and say out loud which label you are restoring.

6. **Apply, then verify content before you touch derived state.** A restore that lands is not yet a restore that works:

   ```bash
   vant health
   vant validate --check
   node scripts/brain-checksums.js verify models/private/<brain>
   ```

   `brain-checksums.js` exits `0` on a match, `1` on divergence, `2` on a usage or unreadable input.

7. **Rebaseline the manifest last, and only by a human decision.** Once the bytes are accepted as correct:

   ```bash
   node scripts/brain-checksums.js write models/private/<brain>
   ```

   This is the one command in this runbook that rewrites the witness. If you cannot say why the new bytes are right, do not run it.

## Verify

The brain is recovered when all three answer clean:

```bash
vant health
node scripts/brain-checksums.js verify models/private/<brain>
vant validate --check
```

Then confirm that the write path works again, not just the read path: make one small, real change through the agent (`vant memory learn restore-check "restore verified"`) and watch `vant health` stay clean and `vant lock status` show the lease released.

## Do not

- Do not run `brain-checksums.js write` to make a red `verify` green. That erases the only record of what changed.
- Do not `vant storage restore` before `verify-backup.js` says `restorable` and before step 3's snapshot exists.
- Do not hand-edit `.audit.json`, `.audit-head.json` or `.brain-anchor.jsonl`. The chain is the evidence; an editor makes it unverifiable, not fixed.
- Do not restore a stone with a guessed password and then write to the brain. A stone that decrypts under the wrong password is a different brain.
- Do not delete `.brain-anchor.jsonl` to clear a divergence. A missing anchor is a gap in the record, not a cleaner record.
- Do not `vant lock force` a lease whose holder you have not identified.

## Tabletop exercise

Run this on a scratch brain, never on a live one. Ten minutes, two people: one operator, one scribe who writes down each answer and each surprise.

1. Copy a brain to `models/private/<scratch>`, point `VANT_BRAIN` at it, and write its manifest (`brain-checksums.js write`).
2. Change one byte in a markdown file and delete a second file. Ask the operator to name the damage using only step 2's commands.
3. Ask which restore they would choose and why. The right answer is the smallest one, and it names the label or the artifact before it names a command.
4. Refuse the drill: hand them a backup whose password is wrong. The operator must stop at `verify-backup.js` and must not apply it.
5. Ask for the one command they must not run yet. The answer is `brain-checksums.js write`.

The exercise feeds the incident-response work in vant#613.

## Related

- [Brain Integrity](/vant/operations/brain-integrity) - the manifest, the five answers, and the skip list
- [Restore Verification](/vant/operations/restore-verification) - what `verify-backup.js` checks
- [Storage](/vant/operations/storage) - snapshots, the WAL, and debris
- [Health](/vant/operations/health) - every check this runbook reads
- [Runbook: Lost Key](/vant/operations/runbook-key-loss) - when the damage is a key, not a file
- [Runbook: Mesh Split](/vant/operations/runbook-mesh-split) - when a restore on one node left the mesh disagreeing
- vant#657, and the integrity gaps named in vant#539 and vant#593