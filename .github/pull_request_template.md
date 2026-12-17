## Description

<!-- Describe your changes -->

## Type of Change

<!-- What type of change does this PR introduce? -->

- [ ] Bug fix
- [ ] New feature
- [ ] Documentation update
- [ ] Refactoring
- [ ] Other:

## Testing

<!-- Describe testing -->

- [ ] Tests pass locally
- [ ] Manual testing done

## Checklist

<!-- Mark all that apply -->

- [ ] My code follows the style guidelines
- [ ] I have performed self-review
- [ ] I have commented complex code
- [ ] I have updated documentation (if applicable)
- [ ] A new component or a new trust boundary is drawn on `docs/security/boundaries.md`

## Security-relevant change

<!-- Answer this when the change touches a security decision: a capability
     gate, key material, a wall or a filter, taint, the audit chain, a
     freshness rule or the quarantine policy. -->

- [ ] This change makes or changes a security decision, and it adds an ADR under `docs/adr/` (start from `docs/adr/TEMPLATE.md`)
- [ ] This change changes an existing decision, so a new record supersedes it and the old one says `superseded by NNNN`
- [ ] This change touches no security decision

## Release checklist

<!-- Answer this when the change cuts or promotes a release. The checklist and
     the gate behind each row are on docs/operations/release-checklist.md. -->

- [ ] `node scripts/release-notes.js <version>` extracts a non-empty body
- [ ] `node scripts/sbom.js --check` passes
- [ ] `node scripts/release-verify.js release/v<version>` reports 0 findings
- [ ] The advisory row was read and the answer is in the release record

## Related Issues

<!-- Link related issues -->

Fixes #

## Additional Context

<!-- Add any other context -->