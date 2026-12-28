---
version: 0.8.6
permalink: /operations/runbook-mesh-split
layout: default
title: "Runbook: Mesh Split"
nav_order: 85
description: The disaster runbook for a mesh split - decide which side owns each topic, reconcile one topic at a time, and never heal a split by copying state.
---

# Disaster runbook: mesh split

> A split is not one fault. Each topic has an owner, and the owner's gate decided whether a vote passed. The recovery is per topic, and the one move that always makes it worse is copying state between nodes.

## When this applies

Run this when any of these is true:

- Two nodes each report themselves as the ring holder, or `vant genesis status` disagrees between them.
- `vant mesh status --peers` shows a peer dead while that node is up and serving locally.
- Votes or settlements stop crossing after a secret change, but each side is healthy alone.
- A rejoining node holds a topic the other side has never seen.

## Do this, in order

1. **Look from both sides before touching either.** These commands are read-only:

   ```bash
   vant mesh status --peers --json
   vant agora status
   vant genesis status
   vant nodes list
   ```

   `mesh status --peers` degrades per peer and prints the error, so one unreachable node does not hide the rest. `agora status` names the buses installed and the pending round-trips. `genesis status` prints the non-secret topology and where the secret came from.

2. **Name the authoritative side per topic, not per node.** Scope resolves where the org model lives (pass-50): the side whose model owns a scoped topic is that topic's owner, and only its gate can say the vote passed. Do not pick the side with more files, more uptime or more votes.

3. **Reconcile one topic at a time.** The merge re-derives status locally, so the wire can never declare a topic passed:

   ```bash
   vant agora pull <node> <topic>
   vant agora push <node> <topic>
   vant notices pull <peer>
   vant notices list
   ```

   `agora pull` merges a peer's ledger into this node. `agora push` sends a local ledger to a peer. `notices pull` takes the board from one peer, or `--all` for every registered peer. The board is merge-only, so a long-absent node converges on the next pull.

4. **Re-push the org replica from the steward.** Replication is a library call, not a CLI verb, and the doc says so rather than inventing one:

   ```js
   const orgSync = require('./lib/org-sync');
   await orgSync.replicate(crewBus, '<node>');
   ```

   The member replaces its replica only for a newer generation, so a replay is safe and an older push is ignored. Check the member's `replicaStatus().generation` if a member still denies a topic it should read.

5. **Re-join a node that lost the ring secret; do not patch it.** Re-running the ceremony re-keys the pair, and both sides must run their half:

   ```bash
   vant genesis create --name <node> --agent <id> --port <port> --joiner <peer> --joiner-agent <peer-id>
   vant genesis join --name <peer> --agent <peer-id> --port <peer-port> --host <node> --host-port <port> --secret <pair-secret>
   ```

6. **Verify the whole mesh, not one node.** A split that is healed on one side still fails on the wire:

   ```bash
   vant mesh status --peers
   vant agora status
   vant genesis status
   ```

## Verify

The mesh is whole when every registered peer answers its shareable report in `vant mesh status --peers`, `vant agora status` shows no pending round-trips you cannot explain, and both sides agree on the topics they share. Then vote once on a scratch topic and watch the ack carry a verdict rather than a transport error:

```bash
vant consensus propose scratch-check
vant consensus vote <id> yay
```

## Do not

- Do not delete `state/genesis.json` on either side to "start clean". It holds non-secret topology that the re-join needs.
- Do not copy `state/` between nodes. A copied ledger hides the split and makes the next reconciliation unsound.
- Do not wipe the side with fewer files or fewer votes. Data volume is not authority; the org model is.
- Do not re-key during an open vote or an in-flight settlement. Finish or abandon the round, then re-join.
- Do not let both sides keep serving the same scoped topic as owner. That is two ledgers, and no merge heals a second owner.
- Do not treat a degraded section in `mesh status` as a failure of the whole mesh. It is the report doing its job.

## Tabletop exercise

Ten minutes, two scratch nodes, no real data. One operator per node and a scribe who records the decisions.

1. Give each node a different ring secret so both are up and neither trusts the other. Ask each operator what they see and what they must not do.
2. Name a topic that exists on both sides with different votes. Ask which side owns it and why. The right answer names the org model, not the vote count.
3. Ask for the command that reconciles one topic. The answer is `vant agora pull <node> <topic>`, run against the owner.
4. Ask for the command that proves the mesh is whole. The answer is `vant mesh status --peers`.

The exercise feeds the incident-response work in vant#613.

## Related

- [Runbook: Corrupted Brain](/vant/operations/runbook-brain-corruption) - when one side's state is damaged, not divergent
- [Runbook: Lost Key](/vant/operations/runbook-key-loss) - when the split began with a secret change
- [Federation Playbooks](/vant/operations/federation-playbooks) - join, vote, sync, catch up
- [Agora](/vant/operations/agora) - the cross-node vote and ledger verbs
- [Steward Runbook](/vant/operations/steward-runbook) - the group install and its incident cookbook
- [Network](/vant/operations/network) - transport posture and allowlists
- vant#657, and the traveler reconciliation gaps in vant#563 and vant#565