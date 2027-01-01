## Config migration

- `infra-kit.json` self-migrates on read: when a layer fails the strict schema, the registry in `src/lib/config-migrations/` deletes the retired keys, rewrites the file, and logs one `Migrated <file>: removed …` line on stderr. A `Migrated infra-kit.json` line means the tracked project file lost a retired key — commit that hunk (`release create|remove` and `worktrees remove` refuse a dirty tree).
- Retiring a key = schema edit + one registry entry + one test. Never leave a retired key "accepted and ignored" in the schema; the loader's strict refusal is the safety net for anything the registry does not know.
- The tracked project layer is not rewritten under `CI` (the strict error carries a setup hint instead). `infra-kit setup` runs the same registry explicitly.
- `setup` also points `~/.infra-kit/infra-kit.json` at this CLI's schema (`$schema` only — the loader refuses `configVersion` outside the committed project file). The update worker runs `setup` after every update, so that file needs no command from the user. The committed `infra-kit.json` is stamped only by `audit --fix --root`.

## Source layers

- `src/` is layered, lowest first: `lib` + `integrations` → `dev` → `tui` → `commands` → `entry`. A folder imports only its own level or below; `@ik/layer-imports` in `eslint.config.js` enforces it (dynamic `import()` included, type-only imports exempt, tests exempt).
- No runtime import cycles: between files, or between the subfolders of `lib`, `integrations` and `commands`. `@ik/no-import-cycle` enforces it and prints the chain. Move the shared code into a module both sides import. If a fixed cycle is still reported, run `pnpm run clean-cache`: the ESLint cache kept it.
- External services are called only from `src/integrations/<service>/`. Each adapter exports functions named by what they do (`dispatchWorkflow`, `readCallerAccount`) with plain arguments and parsed results, through its `index.ts`; an import past the index is a lint error. A new export carries no `$`, no argv and none of the service's own field names, so that the service can be replaced; `runGit`, `runOrca`, the PR fields of `gh` and the Doppler stderr classifiers predate that rule. An adapter takes `cwd` and `quiet` per call, and never prompts or writes to stdout.
- Two checks enforce it: `serviceBoundary` in `eslint.config.js` (who may import `$` or `node:child_process`) and `src/integrations/__tests__/service-ownership.test.ts` (which folder runs which binary, who calls a function that takes argv as data such as `runGit`, HTTP). A local process that is not a service call needs a row in `scripts/service-boundary.js`; a new service needs one in `BINARY_OWNERS` (`service-scan.ts`).
- The release tracker is a port: commands use `getReleaseTracker()` from `src/integrations/release-tracker`, and only `jira-release-tracker.ts` imports `integrations/jira`. A second tracker implements `ReleaseTrackerProvider` and is chosen there. Labels, `--skip-jira` and the `jira*` JSON names still say Jira.
- One command never imports another (`isolate: ['commands']`). Code two commands share moves down into `lib/` (or `integrations/`, `dev/` when it needs those); a command-specific piece such as an argument form lives under its command.
- `entry/` is the composition root: `entry/program` and `entry/command-catalog` import every command. When a lower layer needs something only a higher one can build, the higher one passes it in — `doctor({ catalog })`, `run(options, createDevUi)`, `registerBranchPickers(...)` in `entry/cli.ts`.
- Moves are `git mv` with no re-export shim left behind.

## Adding a command

- The handler lives in `src/commands/<name>/` and returns a structured result; it never calls `process.exit` (throw an `OperationError` / `StructuredRefusalError`, so `finally` blocks and the top-level exit path run).
- Its Commander wiring (options, action, exit code) AND its catalog entry (menu group, `mutating`, tool schema) go into ONE domain module under `src/entry/program/register/` — `release`, `feature`, `worktrees`, `config`, `deploy`, `vendor`, `dev`, `env`, `diagnostics`. `program.ts` composes the wiring, `command-catalog.ts` composes the `<domain>Catalog` arrays; `lifecycle.ts` holds the flags and hooks every command shares.
- A batch command whose run partly failed reports it through `emitOutcome` (`entry/program/emit-outcome.ts`): `status: "partial_failure"` beside the payload, exit 1. An unexpected failure reaches `--json` as `{ status: "error", message }`.
- `dev/dev-server.ts` holds the runner's lifecycle only — boot, restart, watch wiring, teardown. Everything with its own rules lives beside it and is unit-tested alone: `run-plan.ts` (what a run launches), `health-ledger.ts` (row health), `row-activity.ts` (req/min, first error), `restart-scheduler.ts` (debounce and changed files), `dist-build-tracker.ts` (which build wrote a change, lost-save recovery), `dist-changes.ts` (what each backend loaded, so a rewrite with the same bytes restarts nothing), `dev-context-store.ts` (fragments), `helper-version-floor.ts`, `launch-script.ts`, `runner-types.ts`. New runner state goes into such a module, not into the class.
- `ik dev` never loads app code into its own process. Each backend runs in a child: `event-run.ts` (Event Functions, program `src/entry/event-child.ts`), `web-function-run.ts` (a Web Function), `mixed-run.ts` (both). A restart replaces the process, so the OS frees every socket, timer and pool; do not add a cleanup for one library. `parent-watch.ts` ends a backend whose runner was killed. `event-child.ts` is built as one self-contained file (`eventChildBuildOptions` in `scripts/build.js`), because a session runs a copy of it that an auto-update cannot replace.
- The machine daemon is `src/entry/daemon.ts`, built as one self-contained file (`daemonBuildOptions`) that `setup` copies to `~/.infra-kit/daemon/`. Its rules live in `src/lib/machine/`; launchd is reached only through `src/integrations/launchd/`. Its tests use `fakeMachine()`, and `vitest.setup.ts` puts a refusing `launchctl` on PATH: no test may touch the real one. Everything the daemon imports must stay Node-builtins-only.
- A `doctor` check goes into `src/commands/doctor/checks/<domain>.ts` (`agent`, `claude-hooks`, `claude-plugin`, `command`, `env-tokens`, `guidance`, `heavy`, `machine`, `portless`, `project-config`, `shell`, `tools`), returns a `CheckResult` (`check-result.ts`), is called from `doctor.ts`, and is placed in a report section via `SECTION_MEMBERS` in `report.ts`.
- A mutating command that is deliberately ungated is named in `LOW_RISK_MUTATING_ALLOWLIST` (`src/entry/command-catalog/command-catalog.ts`).

## Claude Code hooks (`src/lib/claude-hooks/`, the `ik-hook` bin)

Two kinds of change. The full map, contracts and recovery runbook are in `src/lib/claude-hooks/README.md`.

- **Lane logic** (`lanes/*.ts`, `event.ts`, `verdict.ts`): keep `qa` green (parity corpus, coverage), run `pnpm run mutate:deploy` when the deploy lane changed, then publish. The publish smoke runs before staging; auto-update delivers it. Nothing is regenerated in any repo.
- **Launcher or lane table** (`resources/claude-hooks/ik-hook-launcher.mjs`, `lane-table.ts`): bump `HOOKS_REVISION`, update the launcher header, append a `RELEASED_REVISIONS` row and a `__fixtures__/launchers/r<N>.mjs` byte copy, publish, then `infra-kit audit --fix --root` in starter, review, commit and vendor-sync.
- A new lane enters the table open. A new closed lane, or a launcher that needs new bin output, waits until the bin that supports it has been `latest` for 7 days.

<!-- infra-kit:package:begin -->
<!-- infra-kit:package:version 0.57.0 lib -->

# infra-kit

Workspace package at `apps/infra-kit/cli` — type: **lib**.
This block is generated by `infra-kit audit --fix` — edit text _outside_ the markers, never inside.

## Read first

- `infra-kit.config.ts` — the audit rules this package must satisfy.

## Checks

- `infra-kit audit` — validate this package against its infra-kit rules.
- `pnpm run ts-check && pnpm run eslint-check && pnpm run test` — this package only.
- `pnpm run qa` at the repo root — the full gate; run it before claiming completion.

## Rules

- The public surface is what `package.json` exposes — its `exports` map, or `bin` for a CLI; changing it is a breaking change for every dependent package.
- Run `pnpm run build` before a dependent package can see a change.
- No app-specific logic belongs here.

<!-- infra-kit:package:end -->
