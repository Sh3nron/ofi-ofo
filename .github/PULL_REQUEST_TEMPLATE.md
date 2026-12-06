## Summary

What changed, and why?

## Type of change

- [ ] Bug fix
- [ ] New tool or device integration
- [ ] Installer, packaging, or deployment
- [ ] Documentation
- [ ] Refactor or internal change
- [ ] Breaking change (describe the migration below)

## Verification

How did you test this? Include commands, versions, and the result.

```sh
npm run check
```

- [ ] `npm run check` passes.
- [ ] If installers changed: `shellcheck install/*.sh .github/scripts/smoke-systemd.sh` passes.
- [ ] If deployment files changed: `docker compose config --quiet` passes and the image was smoke-tested.
- [ ] New behavior has a test, or a manual check is described above.

## Security and scope

- [ ] Any new input is validated and bounded.
- [ ] New tools declare the correct `effect` (`read` or `write`) and, for home tools, their target kinds and grants.
- [ ] No tokens, keys, device addresses, personal data, or private logs are included.

## Related issues

Closes #
