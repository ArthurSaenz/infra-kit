/**
 * The files outside `src/integrations` that may import a spawn primitive (`$` from zx, or
 * `node:child_process`). `eslint.config.js` exempts them, and `service-ownership.test.ts` checks that the
 * lists match the source, so a stale entry fails too.
 */

/** @typedef {'$' | 'node:child_process'} SpawnPrimitive */

/**
 * Local process management, which is not a service call. Each file has the one primitive it may import.
 *
 * @type {Record<string, SpawnPrimitive>}
 */
export const LOCAL_PROCESS_FILES = {
  // The dev runner owns its long-lived children: servers, turbo, `ps`, `open`.
  'src/dev/atlas/atlas-open.ts': 'node:child_process',
  'src/dev/dep-closure.ts': 'node:child_process',
  'src/dev/event-run.ts': 'node:child_process',
  'src/dev/launch-script.ts': 'node:child_process',
  'src/dev/managed-child.ts': 'node:child_process',
  'src/dev/turbo-watch.ts': 'node:child_process',
  'src/dev/ui-dev.ts': 'node:child_process',
  'src/dev/web-function-run.ts': 'node:child_process',

  // The `ik-hook` bin runs on each tool call, so it must not load zx or an adapter index.
  'src/lib/claude-hooks/ik-hook-probe.ts': 'node:child_process',
  'src/lib/claude-hooks/lanes/edit-check/run-stage.ts': 'node:child_process',
  'src/lib/claude-hooks/lanes/subagent-qa/gate.ts': 'node:child_process',
  'src/lib/claude-hooks/lanes/subagent-qa/stop-tree.ts': 'node:child_process',

  // infra-kit starts or updates itself.
  'src/commands/setup/auto-setup.ts': 'node:child_process',
  'src/lib/heavy-bin/heavy-bin.ts': 'node:child_process',
  'src/lib/install-manager/npm-root.ts': 'node:child_process',
  'src/lib/session/run-session.ts': 'node:child_process',
  'src/lib/update-check/auto-update.ts': 'node:child_process',
  'src/lib/update-check/run-update-check.ts': 'node:child_process',
  'src/lib/update-check/start-auto-setup.ts': 'node:child_process',

  // The `ik-mcp` bin may bundle only `src/` and Node builtins.
  'src/lib/mcp-proxy/cache.ts': 'node:child_process',
  'src/lib/mcp-proxy/upstream.ts': 'node:child_process',

  // Generic runners: the command is an argument. The ownership test pins who may call them.
  'src/lib/dependency-install/dependency-install.ts': 'node:child_process',
  'src/lib/quiet-shell/quiet-shell.ts': '$',
  'src/lib/run-command/run-command.ts': 'node:child_process',
  'src/lib/spawn-forwarding-signals/spawn-forwarding-signals.ts': 'node:child_process',

  // The adapter of the deploy toolchain; consumer repos pass it their own argv by contract.
  'src/lib/deploy-toolkit/deploy-toolkit.ts': 'node:child_process',

  // The user's editor, `ps`, and Playwright.
  'src/commands/config/config.ts': '$',
  'src/commands/doctor/prune-routes.ts': 'node:child_process',
  'src/commands/e2e/playwright-browsers.ts': 'node:child_process',
}

/** Files that still call a service themselves. This list only shrinks; a new call goes into an adapter. */
export const PENDING_ADAPTER_FILES = [
  'src/commands/change-stats/change-stats.ts',
  'src/commands/env-token-set/env-token-set.ts',
  'src/commands/feature-create/feature-create.ts',
  'src/commands/gh-merge-dev/gh-merge-dev.ts',
  'src/commands/gh-merge-dev/lockfile-merge.ts',
  'src/commands/gh-merge-dev/merge-run.ts',
  'src/commands/gh-merge-dev/resolution/continue.ts',
  'src/commands/gh-merge-dev/resolution/git-text.ts',
  'src/commands/gh-merge-dev/resolution/hand-off.ts',
  'src/commands/gh-merge-dev/resolution/verify.ts',
  'src/commands/gh-release-deliver/gh-release-deliver.ts',
  'src/commands/gh-release-deliver/local-drift.ts',
  'src/commands/gh-release-deliver/merge-preflight.ts',
  'src/commands/gh-release-deliver/prod-deploy-once.ts',
  'src/commands/gh-release-deliver/refresh-local-branches.ts',
  'src/commands/gh-release-deliver/sync-main-into-dev.ts',
  'src/commands/local-deploy/local-deploy.ts',
  'src/commands/local-deploy/preflight.ts',
  'src/commands/release-create/cut-release.ts',
  'src/commands/release-deploy/gh-release-deploy-all/gh-release-deploy-all.ts',
  'src/commands/release-deploy/gh-release-deploy-selected/gh-release-deploy-selected.ts',
  'src/commands/release-remove/release-remove.ts',
  'src/commands/release-rename/release-rename.ts',
  'src/commands/release-rename/rename-preflight.ts',
  'src/commands/release-rename/rename-probe.ts',
  'src/commands/release-rename/rename-steps.ts',
  'src/commands/setup/init/rename-prod-observability.ts',
  'src/commands/worktrees-add/feature-worktrees.ts',
  'src/commands/worktrees-add/worktrees-add.ts',
  'src/commands/worktrees-remove/remove-self.ts',
  'src/lib/git-flow/git-flow.ts',
  'src/lib/git-guard/git-guard.ts',
  'src/lib/merge-dev-records/merge-dev-records.ts',
  'src/lib/package-validator/checks/e2e-check.ts',
  'src/lib/plugin-pointer/claude-cli.ts',
  'src/lib/update-check/update-plugin.ts',
  'src/lib/vendor/sync/git.ts',
  'src/lib/version-utils/load-existing-versions.ts',
  'src/lib/worktrees/feature-base.ts',
  'src/lib/worktrees/feature-branch-refs.ts',
  'src/lib/worktrees/remove-worktrees.ts',
]
