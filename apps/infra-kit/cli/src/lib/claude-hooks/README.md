# claude-hooks

The Claude Code guardrail hooks of every infra-kit repo. All lane logic lives here and runs from the
global CLI as `ik-hook <lane>`. A repo holds only two generated things: `.claude/hooks/ik-hook-launcher.mjs`
and the owned `hooks` block in `.claude/settings.json`.

This file succeeds `.claude/hooks/README.md`. `design-notes.test.ts` checks its citations, and
`lane-table.test.ts` checks that it documents every lane.

## The map

| Lane           | Event / matcher               | Settings command                               | Role                                                  | Verdict channel                                  | Fails                       |
| -------------- | ----------------------------- | ---------------------------------------------- | ----------------------------------------------------- | ------------------------------------------------ | --------------------------- |
| `bash-deploy`  | `PreToolUse` / `Bash`         | `sh` guard → launcher → `ik-hook bash-deploy`  | deploy guard                                          | deny JSON, exit 0                                | **closed**                  |
| `bash-advise`  | `PreToolUse` / `Bash`         | `ik-hook bash-advise`                          | advisory guards                                       | block (stderr + exit 2) or advice (context JSON) | open                        |
| `edit-protect` | `PreToolUse` / `Edit\|Write`  | `sh` guard → launcher → `ik-hook edit-protect` | protected paths                                       | block (stderr + exit 2)                          | **closed**                  |
| `edit-check`   | `PostToolUse` / `Edit\|Write` | `ik-hook edit-check`, timeout 90 s             | format, typecheck, lint feedback                      | block (stderr + exit 2) or context JSON          | open                        |
| `subagent-qa`  | `SubagentStop`                | `ik-hook subagent-qa`, timeout 1800 s          | runs `pnpm run qa` after a subagent that edited files | block (stderr + exit 2)                          | policy closed, timeout open |

The source of this table is `lane-table.ts`. The bin dispatches on it, `ik-hook --lanes` prints it, and
`settings-registration.ts` writes the owned block from it.

- **Closed** means: the lane allows only on one parsed protocol line. Every other outcome denies or
  blocks: a missing `node`, a missing or broken `ik-hook`, a crash, a timeout, a malformed event.
- **Open** means: the harness spawns the lane directly. Exit 127, 64 or 70 does not block.
- `subagent-qa` blocks on a failing `qa`. It allows when its lock wait times out or when it stops `qa` at
  its own deadline. It does not run `qa` for a subagent whose transcript has no Edit or Write call, or
  for one a stop hook has already blocked once.

## Why the Bash lane is two processes

Each process has one exit, so it has one fail direction. The two Bash lanes need opposite ones.

|                | `bash-deploy`                                                             | `bash-advise`                                   |
| -------------- | ------------------------------------------------------------------------- | ----------------------------------------------- |
| Fail direction | closed: any error denies                                                  | open: a broken guard is skipped                 |
| Block channel  | `permissionDecision: deny` JSON, exit 0 (holds under `bypassPermissions`) | stderr + exit 2                                 |
| False positive | **correct**: over-blocking a deploy costs nothing                         | **defect**: blocking `rg deliver src/` is a bug |

Both lanes load the same bin, but each lane is its own lazy chunk (`src/entry/ik-hook.ts:21`). A
broken advisory chunk cannot reach the deploy process. `lane-isolation.test.ts` pins this on the
esbuild metafile. A failure in the shared entry code (`ik-hook.ts`, `event.ts`, `verdict.ts`,
`lane-table.ts`) denies Bash through the deploy lane. That is an accepted cost.

The advisory lane is deliberately not behind the launcher. A `grep` tip that denies every Bash command
is how guards get resented and deleted.

## Launcher, protocol and exit contract

`resources/claude-hooks/ik-hook-launcher.mjs` fronts the closed lanes. It is hand-written and imports
Node builtins only. A relative import would let a broken sibling file disarm it.

1. It reads the event from fd 0 and passes it to `ik-hook <lane>` as `input`, with a 10 s timeout and
   `SIGKILL`.
2. It accepts exactly one stdout line `{"ikHook":1,"lane":"<lane>","decision":"allow"|"deny"|"block","reason":"…"}`
   from an `ik-hook` that exited 0.
3. It translates the line: `deny` → deny JSON, exit 0; `block` → stderr + exit 2; `allow` → no output.
4. Anything else fails closed in the lane's own channel: no line, two lines, non-JSON, a wrong lane, a
   non-zero exit, a signal, a timeout, a spawn error. The reason names the lane and the exit or
   signal, says "infra-kit may be updating; retry in a minute", and points to this runbook. On
   `spawn ENOENT` it says instead that `ik-hook` is not on `PATH` and that a human must run
   `pnpm add -g infra-kit`: a retry cannot install the CLI. It never names a version: the launcher is
   static and cannot know a good one.

**The protocol is append-only forever, in both directions.** Synced launchers must work with every
later bin. A newly synced launcher must work with the bins teammates still run.
`launcher-compat.test.ts` and the publish smoke enforce both (AC13).

Exit contract of `ik-hook`:

| Exit | Meaning                            |
| ---- | ---------------------------------- |
| `0`  | allow, context, or a protocol line |
| `2`  | a verdict, and only a verdict      |
| `64` | usage error or unknown lane        |
| `70` | internal error                     |

## The `sh` guard

The settings command of a closed lane is a `sh` guard around the launcher, generated by
`lane-table.ts`:

```sh
if command -v node >/dev/null 2>&1; then node "$CLAUDE_PROJECT_DIR"/.claude/hooks/ik-hook-launcher.mjs bash-deploy; s=$?; else s=127; fi; [ "$s" = 0 ] || [ "$s" = 2 ] || { printf '…deny JSON…' "$s"; exit 0; }; exit "$s"
```

- It passes the launcher's exit 0 and exit 2 through unchanged.
- It turns "no `node`" and any other launcher exit into a deny (`bash-deploy`) or a block
  (`edit-protect`). So a launcher that does not parse, or crashes, also fails closed.
- The guard text is inside the owned block, so the block digest covers it. A hand edit that weakens
  it fails `infra-kit audit --root`.

## Deploy rules — `lanes/bash-deploy.ts`

The switch is `BLOCK` in that file. Flip a line to open a rule. Delivery has no line, so no line opens
prod.

| Rule                  | State             | What it refuses                                                                                           |
| --------------------- | ----------------- | --------------------------------------------------------------------------------------------------------- |
| `ghApiDispatch`       | on                | `gh api` against `/dispatches` (it POSTs implicitly on `-f`/`-F`)                                         |
| `httpDispatch`        | on                | `curl`, `wget` or any assembled URL that hits `/dispatches`                                               |
| `ghRunRerun`          | on                | re-running a past run: the run may have been a deploy                                                     |
| `ghWorkflowRunDeploy` | on                | `gh workflow run` whose arguments contain `deploy` or `deliver`, or that names the workflow by numeric id |
| `ghWorkflowRun`       | **off** (`false`) | every raw workflow dispatch. Off so the non-deploy workflows stay dispatchable                            |

A segment that prefix stripping empties fails closed for the prefixes in `BARE_PREFIX_FAILS_CLOSED`.
A bare `env` or `time` is not in that set: alone it starts no other command, and the quote-blind
splitter makes that shape from every `env | grep X`, heredoc bodies included.

A verdict this lane changes on purpose is a declared delta in the frozen corpus: the row keeps its
frozen record, names the delta in `expectChange` and carries the new record in `after`.
`verdict-parity.test.ts` lists the declared rows by command.

Delivery is refused unconditionally, in every spelling, with no switch. It merges the release PR into
`main` with `--admin` and deploys prod.

**Allowed:** non-prod deploys through infra-kit (`deploy-all` / `deploy-selected`, preview, then the
same argv with `--yes`). infra-kit itself refuses prod. All reads are allowed: `gh run list` / `view` /
`watch`, `gh workflow view`, `gh api` GETs.

`.claude/settings.json` also carries `permissions.deny` entries for delivery and `doppler secrets`.
They are defence in depth: a `deny` rule survives a missing CLI. Where the two disagree on wrapped or
prefixed forms, the lane is the more precise layer.

## Advisory rules — `lanes/bash-advise.ts`

Six guards, exported as `GUARDS`, run in this order. `doppler` is first: when one command trips two
guards, the secrets one is worth showing.

| Guard             | Verdict        | What it catches                                                                                                                                                                        |
| ----------------- | -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `doppler`         | block          | `doppler secrets …`: it prints secret values into a permanent transcript                                                                                                               |
| `destructive`     | block          | recursive force-remove, bare `git push --force` or a `+refspec`, whole-tree discards (`git reset --hard`, `git clean -f`, `git checkout .` / `git restore .`), SQL `drop` / `truncate` |
| `package-manager` | block          | `npm`, `yarn`, `npx` in a pnpm workspace                                                                                                                                               |
| `style`           | advise         | prefer `rg` over `grep` and over `find -name`                                                                                                                                          |
| `dev-server`      | block / advise | blocks `pnpm dev` (use `ik dev`); advises on `ik dev`                                                                                                                                  |
| `worktree`        | block / advise | raw `git worktree add` / `remove`; advises on `list`                                                                                                                                   |

A guard with `scope: 'segment'` runs per shell segment, so its `^`-anchored regex still matches in
`cd apps/client && …`. `style` reads the whole line: segmenting would strip the pipe that makes
`grep foo | wc -l` acceptable.

## Tests

| File                                                                                      | Covers                                                                                                |
| ----------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `__tests__/verdict-parity.test.ts`                                                        | the frozen corpus (`__fixtures__/verdict-corpus.json`) through launcher → shim → test-built bin (AC1) |
| `__tests__/launcher.test.ts`, `sh-guard.test.ts`, `stdin-race.test.ts`                    | the launcher matrix and the `sh` guard under `/bin/sh` and `/bin/zsh` (AC2)                           |
| `__tests__/launcher-compat.test.ts`                                                       | old launchers → current bin, current launcher → frozen bin output (AC13)                              |
| `__tests__/output-shape.test.ts`                                                          | one protocol line per closed-lane run; never one from an open lane (AC4)                              |
| `__tests__/lane-isolation.test.ts`, `env-inventory.test.ts`                               | lane chunk closures (AC5) and the env reads (AC10)                                                    |
| `__tests__/lane-table.test.ts`, `hooks-revision.test.ts`, `settings-registration.test.ts` | the table, `--lanes`, the generated block, the revision pins, this README's lane coverage             |
| `__tests__/design-notes.test.ts`                                                          | the citations under `## Design notes` and the README headings that code comments name                 |
| `__tests__/lock.test.ts`, `wait-log.test.ts`, `verdict.test.ts`                           | the lock, the wait log and its jq query, the renderers                                                |
| `lanes/__tests__/*.test.ts`                                                               | each lane core; `bash-deploy-coverage.test.ts` pins that every guarded literal is named               |
| `lanes/edit-check/__tests__/`, `lanes/subagent-qa/__tests__/`                             | the toolchain lanes (serial vitest project)                                                           |
| `src/entry/__tests__/ik-hook.test.ts`                                                     | the exit contract (AC6), including exit 70 from a bundle with a throwing lane                         |

Outside `qa`, before each publish (`.github/workflows/publish.yaml`):

- `apps/infra-kit/cli/scripts/smoke-global-install.sh`: the packed tarball in a temp `PNPM_HOME`, the
  whole corpus through the real pnpm shim, and the AC13 matrix.
- `pnpm run mutate:deploy`, when the deploy lane changed (design note below).

## Known limits

1. **A determined agent is not bound.** `eval`, base64 → `sh`, write-a-script-then-run-it. This layer
   shapes the well-meaning agent. The real control is server-side.
2. **`edit-protect` cannot see Bash edits.** It reads `tool_input.file_path`, which Bash events lack.
   `sed -i` on the launcher is invisible to it. The block digest in audit and git catch that later.
3. **A missing or broken CLI denies every Bash and Edit/Write call** in every repo, until a human
   repairs it. This includes `node` off `PATH` (a GUI session with a launchd `PATH`). It is the accepted
   cost of keeping no logic in repos. Before this design every hook failed open in that state. The
   open lanes still pass: they exit 127. See the runbook below.
4. **Shared entry code is one failure domain.** A load failure in `ik-hook.ts` or its three static
   imports denies Bash through the deploy lane. Each lane's own chunk is isolated. The old limit "a
   parse error in the launcher fails open" is closed: the `sh` guard denies on it.
5. **stdin can arrive late.** fd 0 can be a non-blocking pipe the hook reaches before the parent
   writes it, and a single read then throws `EAGAIN`. The bin and the launcher both poll to EOF for
   at most 3 s (design note below). A stdin that never arrives ends in the lane's fail direction.
6. **Rule changes reach every repo by silent auto-update.** No per-repo commit records them. The audit
   trail is the CLI's git history and release notes.
7. **Two `edit-protect` spellings pass.** A hard link to a protected file is a different path with no
   symlink to resolve. And when `.claude/hooks/` does not exist yet, a case-folded spelling
   (`.claude/HOOKS/x`) has no real directory to compare against. Audit's block digest and git catch
   both later.

## Design notes

Why a few things are the way they are. Each note is a story, an incident or a measurement, that the
code sites only need the rule of. `design-notes.test.ts` checks that every note cites a real file at a
reachable line. Citations are relative to `apps/infra-kit/cli`.

### The quality gate queues, it never refuses (`src/lib/claude-hooks/lanes/subagent-qa/gate.ts:46`)

`waitMs: 0` plus a block on contention failed a task that was itself fine whenever a peer held the
lock. Parallel subagents then ping-ponged exit 2 at each other through the model. The gate waits 60 s
and allows on timeout. The next completion re-runs `qa` over the whole monorepo anyway, so a skipped
run costs far less than a task that cannot finish.

### The qa gate runs on `SubagentStop`, not `TaskCompleted` (`src/lib/claude-hooks/lane-table.ts:38`)

`TaskCompleted` fires in two cases only: a task-list `TaskUpdate` that marks a task completed, and an
agent-team teammate that ends its turn with tasks in progress
([hooks reference](https://code.claude.com/docs/en/hooks)). It does not fire when a subagent finishes.
Measured on the maintainer's machine after two releases: no wait-log file existed, so the gate had never
run. `SubagentStop` fires for every subagent, so the gate makes two cuts of its own:

- **No edits, no qa** (`src/lib/claude-hooks/lanes/subagent-qa/gate.ts:226`). The event carries
  `agent_transcript_path`. A transcript with no `Edit`, `Write`, `MultiEdit` or `NotebookEdit` call
  allows without a run: a search or a review cannot have broken `qa`, and a failure would hand it a fix
  it has no tool for. A missing or unreadable transcript counts as edited. A write through Bash is not
  seen.
- **One round of feedback** (`src/lib/claude-hooks/lanes/subagent-qa/gate.ts:305`). The harness
  sets `stop_hook_active` once a stop hook has blocked the subagent. The gate then allows. A second
  block on a `qa` the subagent cannot fix (a flake, another session's edit) would never end.

Both write one `skip` record (`reason: "no-edits"` or `"stop-hook-active"`) to the wait log.

The lane is named `subagent-qa`, not `task-qa`, on purpose. A CLI older than this revision answers the
unknown lane with exit 64, which blocks nothing. Under the old name it would have run the old gate on
every subagent, with neither cut.

### `waitMs` means what it says (`src/lib/claude-hooks/lock.ts:233`)

The legacy acquire loop was bounded by an attempt count as well as by the deadline. The count was
almost always smaller: 100 attempts × a 50 ms poll capped every wait at about 5 s. Measured: at
`waitMs: 60_000` the call returned null after 5 385 ms. The suite had pinned only `waitMs: 0`. The loop
is bounded by the deadline now. `MAX_STEALS` bounds steal churn only. `lock.test.ts` pins the contract.

### A skipped check has to be audible (`src/lib/claude-hooks/lanes/edit-check/pipeline.ts:357`)

Losing the lock once skipped every stage and printed nothing. To the agent that looks like a clean
run. `edit-check` now reports a skip through `additionalContext` and still exits 0. Not exit 2:
blocking on contention repeats the ping-pong incident in the faster loop. Not stderr: measured, a
PostToolUse hook's stderr is dropped on exit 0, while `additionalContext` arrives verbatim.

### The gate stops its own qa, and logs every run (`src/lib/claude-hooks/lanes/subagent-qa/gate.ts:26`)

The harness SIGKILLs the gate at its `timeout`. A SIGKILL runs no `finally`, and turbo puts each task in
its own process group, so qa kept running after the gate died. The gate runs qa detached and stops it
itself 30 s before that cap, counted from hook start: SIGINT to the group, SIGKILL after 10 s, then each
process from a tree snapshot taken before the first signal
(`src/lib/claude-hooks/lanes/subagent-qa/stop-tree.ts:77`). A stopped qa allows, like a skip. The gate
forwards SIGTERM, SIGINT and SIGHUP to qa's group, because `detached` means qa no longer dies with the
gate. The pnpm shim `exec`s node, so the harness signal reaches the gate itself.

The cap is `SUBAGENT_QA_TIMEOUT_S` (1800 s; qa deadline 1770 s), sized for a qa that waits for
machine-wide heavy slots. A run budgets from the cap its settings really carry
(`src/lib/claude-hooks/lanes/subagent-qa/harness-budget.ts:55`): the smallest `timeout` of every
`SubagentStop` entry naming `subagent-qa` in the project's `settings.json` and `settings.local.json` and
in `~/.claude/settings.json`, capped at the table value. An entry with no `timeout` counts as 600 s, the
harness default; no entry at all, or a file that cannot be read or parsed, gives 600 s. The CLI
auto-updates but settings change only through `infra-kit audit --fix --root`, so a new gate under a
600 s entry is the normal state of a repo that has not regenerated yet.

Every gate appends to `~/.cache/claude-hooks/waits.jsonl` (`src/lib/claude-hooks/wait-log.ts:88`): a
`start` record once it holds its lock (`waitedMs`, `deadlineMs`, `lock: false` for a skip) and an `end`
record from `finally` with `outcome` `ran`, `failed`, `skipped`, `timeout` or `interrupted`, plus
`orphans`. A `start` with no `end` is a gate the harness killed. Records from this CLI add `impl: "cli"`
and `cliVersion`; legacy records have neither. The file rotates by rename at 256 KB and keeps four
rotations. `CLAUDE_HOOK_LOG_DIR`, `CLAUDE_HOOK_QA_DEADLINE_MS` and `CLAUDE_HOOK_QA_GRACE_MS` are test
seams, not switches: the deadline and grace ignore values under 1 s and 100 ms.

Skip, timeout and kill rates per repo, on a mixed old/new log (pinned by `wait-log.test.ts`):

<!-- wait-log-query -->

```sh
cat ~/.cache/claude-hooks/waits*.jsonl | jq -s '
  group_by(.id)
  | map({repo: (map(select(.event == "start"))[0].repo // "?"),
         outcome: (map(select(.event == "end"))[0].outcome // "killed")})
  | group_by(.repo)
  | map({repo: .[0].repo, total: length,
         outcomes: (group_by(.outcome) | map({key: .[0].outcome, value: length}) | from_entries)})'
```

### Stage 3b has never fired, and stays (`src/lib/claude-hooks/lanes/edit-check/pipeline.ts:217`)

The re-lint after reformatting looks for rules ESLint fixed and Prettier put back. Measured across
every real candidate in this repo: zero conflicts. It is insurance against config drift, not a live
detector. It stays because the failure it catches is silent and would repeat on every edit.

### The deploy lane is tested by mutation, not by reading (`src/lib/claude-hooks/lanes/__tests__/bash-deploy-coverage.test.ts:1`)

`pnpm run mutate:deploy` (`scripts/claude-hooks/mutate-deploy.mjs` at the repo root) deletes each
member of `SHELL_WRAPPERS`, `PREFIX_COMMANDS`, `BARE_PREFIX_FAILS_CLOSED`, `GUARDED_TOOLS`,
`INFRA_KIT_HEADS` and the `gh` dispatch head in a temp copy of the lane. It runs `bash-deploy.test.ts`
and the deploy rows of the corpus against each copy. It requires 0 survivors, or each survivor recorded
with a reason in `lanes/__tests__/__fixtures__/deploy-mutation-survivors.json`. The legacy one-off run
found 22 survivors, among them `dash`, `ksh`, `fish`, bare `infra-kit` and the `npm` / `npx` heads. Their
rows exist now: the first scripted run killed 49 of 49 in about 3 s.

Two traps make this measurement lie. The script guards both:

- **A row that names a literal does not test it.** `stdbuf -oL bash -c "…"` names `stdbuf`, but with
  `stdbuf` deleted the wrapper scan still denies, so the row passes either way. Prefix rows must carry
  no shell wrapper.
- **A mutant that does not parse fails every test, which reads as "killed".** Each mutant must load
  with exactly its literal gone, and the unmutated copy must pass the same path first.

### The launcher and the bin poll stdin to EOF (`src/entry/ik-hook.ts:48`)

fd 0 can be a non-blocking pipe that the hook reaches before its parent writes it. A single
`readFileSync(0)` then throws `EAGAIN`. On a closed lane the empty event denies a legitimate call; on
an open lane it skips every guard. Both readers poll to EOF, bounded at 3 s, inside the launcher's
10 s budget. The launcher keeps its own copy (`resources/claude-hooks/ik-hook-launcher.mjs:21`): it may
have no relative import, so the two cannot share a module.

### The guard is `if … then node …; s=$?`, not `&& exec … ||` (`src/lib/claude-hooks/lane-table.ts:65`)

With a `node` that is present but not executable, `exec` fails, and a non-interactive `sh` or `zsh`
exits 127. That fails open. The `if` form keeps the exit in `s` and denies on it. Measured under both
shells, with a real `PATH` and with a launchd `PATH`.

## Two kinds of change

1. **Lane logic** (`lanes/*.ts`, `event.ts`, `verdict.ts`): edit, keep CLI `qa` green (parity,
   coverage), run `pnpm run mutate:deploy` if the deploy lane changed, publish. The publish smoke runs
   before staging. Auto-update delivers it. **Nothing is regenerated in any repo.**
2. **Launcher or lane table** (`resources/claude-hooks/ik-hook-launcher.mjs`, `lane-table.ts`): bump
   `HOOKS_REVISION`, update the launcher header, add a `RELEASED_REVISIONS` row and a
   `__tests__/__fixtures__/launchers/r<N>.mjs` byte copy, publish, then run `infra-kit audit --fix --root`
   in starter (its `qa` stays red until you do), review, commit, vendor-sync.
   - A new lane enters the table **open**. An older CLI answers an unknown lane with 64, which blocks
     nothing on an open lane but denies every call on a closed one.
   - A new closed lane, or a launcher change that needs new bin output, needs a CLI-first rollout:
     the bin that emits it is `latest` for at least 7 days and every Phase 4 gate is re-confirmed
     before starter regenerates. `protocol-lines.v1.json` fails a launcher that needs output an old
     bin does not emit.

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
