---
version: 0.8.6
permalink: /operations/runbook-key-loss
layout: default
title: "Runbook: Lost Key"
nav_order: 84
description: The disaster runbook for a lost key - name which key it is first, because two cannot be recovered in place and the rest can be rotated.
---

# Disaster runbook: lost key

> The most damaging move here is the fast one: generating a new key and carrying on. Name the key first. Two classes of key cannot be recovered in place, and the rest can be rotated at a cost you can state.

## When this applies

Run this when any of these is true:

- `vant brain-unlock --status` answers `Has secret: false` and you cannot find the password.
- A read fails with `STORAGE_DECRYPT_KEY_REQUIRED` or `STORAGE_ENCRYPT_KEY_REQUIRED`, which means the store is encrypted and the key is missing.
- `vant genesis join` refuses, or peers reject signed envelopes after a secret changed.
- `vant keys` answers `No keys yet` on a host that used to sign.

## Name the key first

| Key | What it protects | Where it lives | If it is lost |
|---|---|---|---|
| `VANT_BRAIN_PASSWORD` | the horcrux stone (the encrypted backup image) | your secret store, or the stone filename's `p_<password>` token | the stone cannot be decrypted; the brain is unaffected unless the stone was the only copy |
| `VANT_STORAGE_KEY` | files written with at-rest encryption on (`VANT_STORAGE_ENCRYPT=1` or `required`; fresh installs write `required`) | env, secret store, or `.env` | ciphertext cannot be read; there is no re-key command, but escrow shares can rebuild the key |
| `VANT_TOKEN_SECRET` | auth tokens, and the audit head's HMAC | env or `.env` | tokens re-mint; anchor HMAC rows become unverifiable, the ledger rows stay readable |
| `VANT_AUDIT_HEAD_SECRET` | audit head and offsite anchor HMAC | env or `.env` | the old head MAC cannot be verified; with `VANT_AUDIT_HEAD_REQUIRE_DEDICATED=1`, reads and writes fail closed |
| `VANT_MESH_SECRET` | the ring/pair envelopes between nodes | env, or process memory between restarts | the node cannot join or verify its peers; rotation is a re-genesis |
| signing keys (`vant keys`) | agent material and signatures | the state tree, minted on first sign or genesis | a new identity; old signatures still verify against the old public key |

The stone password, the at-rest key and the audit-head key cannot be rebuilt in place. Everything else is a rotation with a cost you can state.

## Do this, in order

1. **Inventory what is actually missing, read-only.** Do not clear anything yet:

   ```bash
   vant secret list
   vant brain-unlock --status
   vant genesis status
   vant keys
   ```

   `secret list` names each type and its env var. `brain-unlock --status` says whether a brain password is present, without unlocking. `genesis status` prints the non-secret topology and the secret source. `keys` prints the signing keys this host holds.

2. **For a stone, read the filename before you guess.** Stones follow `<agent>-p_<password>.svg`, and the literal text after `p_` is the password. If the file was renamed, that clue is gone. Test a candidate without restoring anything:

   ```bash
   VANT_BRAIN_PASSWORD="<candidate>" vant horcrux inspect models/backup/<stone>.svg
   node scripts/verify-backup.js models/backup/<stone>.svg --password "<candidate>"
   ```

   `horcrux inspect` previews the contents with the password. A `p_` filename resolves its password automatically only inside a `boot/` directory; elsewhere set `VANT_BRAIN_PASSWORD` (or `VANT_ALLOW_FILENAME_PW=true` when you trust the name). `verify-backup.js` exits `0` only for `restorable` and `1` for a refusal; a refusal cannot tell "corrupt" and "wrong password" apart, and it says so.

3. **For at-rest encryption, stop writing and find the old key.** There is no re-key command. The store refuses with `STORAGE_DECRYPT_KEY_REQUIRED` rather than guessing. Options, in order: recover `VANT_STORAGE_KEY` from the secret store or the host's env backup; if you split an escrow key with `vant key split`, gather the threshold shares and run `vant key recover --share <file> ... --out <key-file>` (see [Encryption](/vant/security/encryption)); restore a backup taken before encryption was switched on; treat the ciphertext as lost and restore the brain from a stone or a snapshot. Do not set a new key on the same tree and keep writing. If you find the old key, re-enter it and check what is readable before restoring anything:

   ```bash
   export VANT_STORAGE_KEY=<old-key>
   vant health
   vant storage snapshots
   vant storage restore <id>                        # only if a snapshot is the recovery path
   vant horcrux restore models/backup/<stone>.svg   # or restore from a stone
   ```

4. **Rotate the keys that can be rotated, one at a time.** For the mesh, re-running the ceremony re-keys the pair, and both sides must run their half:

   ```bash
   vant genesis create --name <node> --agent <id> --port <port> --joiner <peer> --joiner-agent <peer-id>
   vant genesis join --name <peer> --agent <peer-id> --port <peer-port> --host <node> --host-port <port> --secret <pair-secret>
   ```

   The secret never crosses the wire; exchange it out of band. Re-running create or join is the documented rotation, so there is no separate re-key verb.

5. **Verify the posture after each rotation.** A rotation that leaves one side on the old secret looks healthy locally and fails on the wire:

   ```bash
   vant health
   vant validate --check
   vant genesis status
   vant mesh status --peers
   ```

## Verify

The install is recovered when:

```bash
vant brain-unlock --status
vant health
vant mesh status --peers
```

`brain-unlock --status` shows the secret present, `health` has no `fail`, and every peer answers its shareable report. For a stone, add one full `verify-backup.js` run on the artifact you would actually restore from.

## Do not

- `vant secret clear --all` and `vant secret clear brain` clear only this process's in-memory cache; they do not remove a key from `.env`, the environment or your secret store. To retire a key, replace it at the source.
- Do not regenerate `VANT_STORAGE_KEY` in place on an encrypted tree and keep writing. New writes under a new key leave the old rows unreadable and the damage harder to name.
- Do not re-key the mesh during an open vote or an in-flight settlement. Finish or abandon the round first, then rotate.
- Do not delete a stone that failed to unlock. A `brain-unlock` failure may be a missing password, not a bad stone, and the file is the only copy you have.
- Do not store a candidate key with `vant secret set`. That store is per-process and refuses to persist; use the env var or your secret store.
- Do not copy one node's `state/genesis.json` onto another node. Topology is not the secret, and a copied file hides the split instead of healing it.

## Tabletop exercise

Ten minutes on a scratch brain with no real secret in play. The scribe records the decisions, not the commands.

1. Hand the operator a stone whose filename has been changed so the `p_` token no longer matches the password. Ask them to name the class of damage and the first command they run.
2. Hand them an encrypted scratch tree with `VANT_STORAGE_ENCRYPT=1` and no `VANT_STORAGE_KEY`. Ask what they must not do. The answer is "set a new key and keep writing".
3. Ask which key rotation is safe during an open vote. The answer is none; rotate after the round closes.
4. Ask for the read-only command that proves the mesh is whole again. The answer is `vant mesh status --peers`.

The exercise feeds the incident-response work in vant#613.

## Related

- [Runbook: Corrupted Brain](/vant/operations/runbook-brain-corruption) - when the damage is bytes, not a key
- [Runbook: Mesh Split](/vant/operations/runbook-mesh-split) - when a key change split the ring
- [Restore Verification](/vant/operations/restore-verification) - the artifact check before a restore
- [Federation Playbooks](/vant/operations/federation-playbooks) - join and re-join recipes
- [Steward Runbook](/vant/operations/steward-runbook) - key rotation in a group install
- vant#657, and the purpose-key hierarchy in vant#597