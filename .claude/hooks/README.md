# Claude Code hooks

The guardrail hooks are `ik-hook` lanes from the global infra-kit CLI. This repo holds only two generated
pieces: `ik-hook-launcher.mjs` in this folder and the `hooks` block in `.claude/settings.json`. Regenerate both
with `ik audit --fix --root` in starter-workspace; other repos receive them through `ik vendor sync`.

The map — every lane, what it refuses, which way it fails, and where each rule switch lives — is in the
infra-kit repository: `apps/infra-kit/cli/src/lib/claude-hooks/README.md`.

## Recovery runbook: every Bash call is denied

**Symptom.** Every Bash call (and every Edit/Write) is denied with "infra-kit … got no verdict from
ik-hook (exit … / ENOENT / timeout) - failing closed" or "infra-kit deploy guard could not run (node or
launcher exit …)". The agent cannot repair this. A human must, in a terminal.

1. **A bad release.** The maintainer re-points `latest` at the last good version, so machines that
   are already rolled back do not re-install the bad one:
   `npm dist-tag add infra-kit@<last-good> latest` (npmjs 2FA prompt), then
   `npm deprecate infra-kit@<bad> "<reason>"`. The updater runs only from `ik`, reads only `latest`, and
   never downgrades.
2. **On each affected machine**, in a terminal: `pnpm add -g infra-kit@<last-good>`. Name the version:
   `@latest` is served from a stale pnpm cache. Then run `ik-hook --lanes` to confirm.
3. **Fix forward** in the next release.

For a broken local install, step 2 is enough. For `node` off `PATH`, start the session from a login
shell, or fix the launchd `PATH`. `infra-kit doctor` shows whether `node` and `ik-hook` resolve on a
login-less `PATH`. There is no env-var bypass, by design.
