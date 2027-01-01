---
version: 0.8.6
permalink: /operations/release-signing
layout: default
title: Release Signing and Key Custody
nav_order: 70
description: Who holds what for a release, how identity rotates when it must, how the chain recovers from a lost or compromised credential, and the gaps that still have no mechanism.
---

# Release Signing and Key Custody

> Vant ships with **no long-lived signing key**. Release trust comes from a short-lived identity that GitHub mints per job run, plus provenance bound to the tarball digest. Lane-published cuts carry the npm registry attestation; the 0.8.6 manual-first cut carries the release's attached SLSA provenance, SBOM and cosign bundle. This page is the custody record for that identity: who holds each credential, how to rotate it, how to recover when it is lost or compromised, and what a consumer must do when it changes.

The cut procedure itself lives in [Release](/vant/operations/release). This page covers only custody and trust.

## The short version

There is no private key to store, back up, or leak. For lane-published cuts, the trust anchor is the pair `dhaupin/vant` plus `.github/workflows/release.yml`. npm accepts a publish only from that repository and that workflow file, proven by an OpenID Connect token that GitHub issues for one job run and that expires with it.

- The `publish` job declares `permissions: id-token: write` and, for lane-published cuts, runs `npm publish --provenance --tag <latest|next>`. The 0.8.6 manual-first cut skips that push.
- For lane-published cuts, the npm registry records a **provenance attestation** that binds the tarball digest to the repository, the workflow file, and the commit.
- The 0.8.6 hand publish happens outside GitHub OIDC, so npm records no registry attestation for it. The tag lane packs the registry-served tarball, attests it in GitHub Actions, and attaches the SLSA provenance, SBOM and cosign bundle to the release.
- `scripts/verify-release.cjs` refuses a cut whose npm registry attestation is missing by default. Only the 0.8.6 cut passes `--allow-missing-npm-attestation`, which relaxes that one check while still verifying the version's dist-tag (`latest`, or `next` for prereleases), the served tarball's `dist.integrity`, the full tarball ladder, and the GitHub release asset. It refuses a draft release object, a prerelease flag that disagrees with the version, any tarball that does not hash to `dist.integrity`, or any release asset that is not the same bytes.

A consequence: **key rotation for a release is credential rotation plus a settings change.** No consumer re-pins a public key, because no public key exists (see [Known gaps](#known-gaps)).

## What the chain proves, and how to check it

| Claim | Checked by | Command a reader can run |
|-------|-----------|--------------------------|
| the tag matches the packaged version | `release.yml` gate | `node -p "require('./package.json').version"` and `git tag --points-at HEAD` |
| the registry serves this version at its dist-tag | `verify-release.cjs --npm` | `npm view vant-os@0.8.6 version` and `npm view vant-os dist-tags --json` |
| a provenance bundle exists for the tarball | `release.yml` verify and `vant verify` | 0.8.6: download `vant-os-0.8.6.tgz.provenance.json`, `.sbom.json`, and `.sigstore.json` from the release; later cuts also carry `npm view vant-os@<version> dist.attestations` |
| the served bytes match the registry metadata | `verify-release.cjs --npm` | `npm pack vant-os@0.8.6` then compare with `npm view vant-os@0.8.6 dist.integrity` |
| the GitHub release is published and its prerelease flag matches the version | `verify-release.cjs --gh` | `gh release view vX.Y.Z --json isDraft,isPrerelease` |
| the GitHub release carries the same bytes | `verify-release.cjs --gh --asset` | download the asset, `sha512sum` it against `dist.integrity` |
| the source tarball matches the release commit | `verify-release.cjs --gh` | `git archive` of the tag commit |
| installed dependencies are signed | npm client | `npm audit signatures` |

`scripts/verify-release.cjs` prints one `[verify-release] PASS ...` line per leg and exits non-zero on the first failure, so a green run is a receipt, not an opinion.

## Custody: who holds what

| Credential | Where it lives | Who holds it | What it authorises | Rotation cost |
|------------|----------------|--------------|--------------------|---------------|
| npm account password and second factor | the owner's password manager and authenticator | repository owner | claiming the package name, changing package settings | minutes; no consumer action |
| npm **trusted publisher** row (`dhaupin/vant`, `release.yml`) | npmjs.com, package `vant-os`, Settings, Trusted Publishing | repository owner | every automated `npm publish` through OIDC | minutes; required after a workflow rename or a repository move |
| GitHub repository admin and tag push rights | GitHub organisation and branch rules | owner and the collaborators the owner adds | the release lane trigger (a tag push); the 0.8.6 npm package is hand-published | minutes |
| `GITHUB_TOKEN` | minted per workflow run by Actions | nobody; it dies with the job | creating the release object, uploading the asset (`contents: write`) | none; it is per-run |
| GitHub OIDC `id-token` | minted per job run by Actions | nobody; it expires with the run | the provenance mint at npm | none; it is per-run |
| `DOCKERHUB_USERNAME` and `DOCKERHUB_TOKEN` | repository secrets | owner | pushing the image tags in `docker.yml` | minutes; re-run the image build |

There is deliberately **no `NPM_TOKEN`**. The `release.yml` header states this: a stored publish token would be a credential that outlives a job and can be copied out of a runner. Its absence is the control.

Some controls live outside the tree. Branch protection is an operator check (`GITHUB_TOKEN=... node scripts/branch-protection.js --repo dhaupin/vant --branch main`, documented in [CI](/vant/operations/ci)), not a CI step. GitHub tag protection and the npm account's recovery codes are owner-recorded settings. See [Known gaps](#known-gaps).

## Rotation

Rotate only when the trigger is real. Each row is a complete procedure.

### The npm account credential

Trigger: staff change, device loss, a suspected credential exposure, or the scheduled rotation the owner keeps for all accounts.

1. Sign in on npmjs.com, change the password, and re-enrol the second factor.
2. Revoke every session and every personal access token on the account.
3. Confirm the trusted publisher row still names `dhaupin/vant` and `release.yml`; a password change does not touch it, but a session-wide revocation is the moment to read it back.
4. Run a `verify-only` dispatch of `release.yml` to confirm an already published cut still passes. It does not publish. The next real published cut (a tag push or a `publish` dispatch on a version tag) is what proves the lane still mints.

### The trusted publisher row

Trigger: the workflow file is renamed or moved, the repository is renamed or transferred, or the row itself may have been altered.

1. On npmjs.com, delete the existing trusted publisher row for `vant-os`.
2. Add it again: repository `dhaupin/vant`, workflow file `release.yml`, environment `npm-release`.
3. Push the next tag, or dispatch `publish` on a version tag, to prove the row still mints. `verify-only` only re-checks an already published cut. A cut whose row no longer matches refuses at npm with an authorisation error; the row is the gate.

Old attestations stay valid. An attestation is bound to a commit and a workflow, not to the current settings, so rotation never invalidates a shipped release.

### The Docker Hub token

Trigger: any doubt about the token, or a change of the account that owns the `dhaupin/vant` image.

1. Create a new access token scoped to read and write on the image repository.
2. Replace the `DOCKERHUB_TOKEN` repository secret with it.
3. Revoke the old token at Docker Hub.
4. Re-run the `docker.yml` build job and confirm the push succeeds.

### The repository's own secrets and sessions

Trigger: a compromised collaborator account, a lost laptop with a live GitHub session, or a leaked token of any kind.

1. Revoke the collaborator's access, or their sessions.
2. Rotate every repository secret (`DOCKERHUB_*`).
3. Review the release list for objects this repository did not mint, and the tag list for tags nobody pushed.
4. Re-run the trust ladder against the current version, as below.

## Recovery

Every recovery path starts with the same measurement and never with deleting a tag. A tag keys the release object and its asset, and `verify-release.cjs` judges the tag's commit.

For 0.8.6, add `--allow-missing-npm-attestation` to the npm leg; omit it for later versions. The full ladder flags match the `verify` job in `.github/workflows/release.yml` (also listed under [Verifier commands](/vant/operations/release-checklist#verifier-commands)):

```bash
V=0.8.6
node scripts/verify-release.cjs --npm --version "$V" \
  --probe "const p=require('vant-os');if(p.getVersion()!=='$V')process.exit(1)" \
  --forbidden 'models/,tmp/,labs/,tests/,packs/,web/' \
  --allowed 'docs/security/known-gaps.md,web/dashboard/,web/relay/,web/kit/,packs/public/,models/public/,.env.example' \
  --allow-missing-npm-attestation
GITHUB_REPOSITORY=dhaupin/vant node scripts/verify-release.cjs --gh --tag "v$V" --asset "vant-os-$V.tgz"
```

The `--gh` leg uses `gh`; set `GH_TOKEN` or log in first.

### Lost second factor, account still yours

Use the npm recovery codes. If they are gone too, npm support is the only path. This is the one case where a release is blocked with no local remedy: no publish can proceed without the account, and that refusal is correct. Existing versions stay installable the whole time, because a published tarball needs no account to serve.

### Trusted publisher row deleted or misspelled

The next publish refuses. Re-add the row as in [Rotation](#the-trusted-publisher-row), then re-run the cut. Nothing else is affected: the release object, the asset, and the previously published attestations are untouched.

### npm account compromised

1. Recover the account and rotate the credential as above.
2. Read what the attacker did: `npm view vant-os versions --json`, then the publish times and the attestations for each version.
3. Deprecate any version the repository did not mint: `npm deprecate "vant-os@<version>" "not published by dhaupin/vant"`.
4. Publish a fixed version through the lane, which mints a fresh attestation.
5. Announce it. Publish a GitHub security advisory and add the `CHANGELOG.md` and GitHub release notes rows. There is no separate mailing list (see [Known gaps](#known-gaps)).

### GitHub repository or organisation compromised

1. Revoke sessions, collaborator access, and every token.
2. Rotate the repository secrets.
3. Diff the release list and the tag list against the changelog. A tag with no changelog entry, or a release with no matching tag commit, is evidence.
4. Re-run both `verify-release.cjs` legs on the current version.
5. If a tag was moved, treat the release as suspect: cut a new patch version. Do not move the tag back; consumers may already hold the bytes.

### The bytes do not match

A failed sha512 or asset comparison means the registry copy and the release asset diverged. Do not re-upload over it silently. Measure first:

```bash
npm pack vant-os@0.8.6 --pack-destination /tmp
sha512sum /tmp/vant-os-0.8.6.tgz
npm view vant-os@0.8.6 dist.integrity
```

Then re-run the release lane (a tag re-run or a publish dispatch on the tag) so the release job re-uploads the assets with `--clobber`. `verify-only` checks only and never attaches files. A partial attachment repairs itself on that lane re-run; a registry-side mismatch needs a patch release, not an edit.

## What a consumer does when identity rotates

Nothing, in the normal case. A consumer holds no Vant public key, so a rotation adds nothing to their trust store. The checks they run are the same before and after:

- `npm audit signatures` verifies the registry's sigstore-backed signatures and the provenance attestation for every installed package.
- The lockfile's `integrity` field pins the sha512 per tarball; a rewritten tarball fails the install.
- `vant verify` checks the artifact digest against the provenance statement, the SBOM checksum, and the cosign bundle certificate identity. Run the `cosign verify-blob` command below when you also need the signature mathematics and Rekor proof checked offline.
- For a source checkout, `git verify-tag` is **not** part of this chain: tags are not signed today (see [Known gaps](#known-gaps)).

For the release tarball, use the bundle attached beside it (`vant-os-0.8.6.tgz.sigstore.json` for 0.8.6) and the `release.yml` identity:

```bash
cosign verify-blob \
  --certificate-identity-regexp 'https://github.com/dhaupin/vant/.github/workflows/release.yml@.*' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  --bundle vant-os-0.8.6.tgz.sigstore.json \
  vant-os-0.8.6.tgz
```

When a version carries no provenance bundle in its release, or a later lane-published version carries no npm registry attestation, treat the version as unverified. For 0.8.6, verify the release's attached SLSA provenance, SBOM and cosign bundle; the hand publish has no npm registry attestation. That is the one signal this page asks a consumer to act on.

## Known gaps

These are real, and each is a tracked issue or an owner-side setting.

| Gap | What is missing | Where it is tracked |
|-----|-----------------|---------------------|
| no signed git tags | `git verify-tag` proves nothing because `v*` tags are lightweight or annotated but unsigned | vant#539 |
| older cuts lack provenance files | A release cut before vant#539 may lack `.provenance.json`, `.sbom.json`, and `.sigstore.json`. `verify-only` warns on those cuts; lane cuts require them | vant#539 |
| advisory publication is GitHub-only | Published advisories live in GitHub Security Advisories and `CHANGELOG.md`. There is no separate mailing list or feed | vant#572 |
| recovery codes are undocumented | where the npm account's recovery codes are stored is not recorded in this repository | owner decision |
| 0.8.6 has no npm registry attestation | `0.8.6` is the hand-published first cut; it happens outside GitHub OIDC, so npm records no registry attestation for it. The tag lane packs the registry-served tarball, generates its SLSA provenance, SBOM and cosign bundle, and attaches them to the release; verify those with `vant verify`. npm registry attestations begin with the lane-published cuts after 0.8.6 | `MANUAL_FIRST_VERSION` in `release.yml` |
| repository protection is partly outside the tree | branch protection is an operator check through `scripts/branch-protection.js` (documented in operations/ci, not run in CI); tag protection is an owner-recorded GitHub setting | owner to record |
| image verification needs the registry | `docker.yml` signs and verifies pushed image digests with cosign and build provenance, but an air-gapped consumer must verify the bundle offline with `cosign verify` | vant#539 |