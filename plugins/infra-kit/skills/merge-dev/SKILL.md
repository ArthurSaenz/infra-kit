---
name: merge-dev
description: Merge origin/dev into open release branches through infra-kit's release merge-dev, autonomously — clean merges pushed once they pass qa, real conflicts and clean merges that fail qa fixed, qa-verified and pushed by the agent in CLI-owned worktrees, with no human stop.
argument-hint: [<version,...>] [--verify <cmd>]
disable-model-invocation: true
allowed-tools: Bash(infra-kit release list --json*)
---

# merge-dev — merging dev into release branches, autonomously

CLI on PATH: !`zsh -c 'infra-kit version --json' 2>/dev/null || echo '{"error":"infra-kit not on PATH"}'`

Git on PATH: !`zsh -c 'git --version' 2>/dev/null || echo '{"error":"git not on PATH"}'`

Root `qa` script: !`node -e 'const s=require("./package.json").scripts||{};console.log(s.qa?"present":"absent")' 2>/dev/null || echo absent`

The command is `infra-kit release merge-dev`. Everything below is about running that command through
`Bash`, with `--json --agent` on every call.

In a repo whose `infra-kit.json` sets `"gitFlow": "main"` there is no `dev`: the command merges
`origin/main` into the open releases instead, and every `dev` / `origin/dev` below reads as `main` /
`origin/main`.

**Version floor.** Read the lines above first. On `{"error": …}` from either, or an `infra-kit
version` below `0.11.15`, or a `git --version` below `2.42` (git needs to be that new for
`AUTO_MERGE`, which the resolution hand-off reads per worktree), tell the human to update — `pnpm add
-g infra-kit@<version>` with the version `pnpm view infra-kit version` prints (a bare `@latest` can
reinstall the cached old one) or `infra-kit setup` for the CLI, their system package manager for git —
and stop.

**cwd.** Every call runs from the directory Claude Code was launched in — the repo root. If the
shell was `cd`'d elsewhere, `cd` back first (the CLI also accepts `-C <dir>`).

Do not reproduce any step with `git merge`, `git commit`, `git push` or `gh`. Those skip the
mechanical checks the CLI makes — the scope check against `AUTO_MERGE`, the tree binding, the atomic
push, the recorded-dev reclassify.

## 0. The autonomy contract

The human invoking this skill is the go-ahead for the whole run, pushes included — a merge into a
release branch is only done once it is pushed. You drive it end to end with **no** stop for the
human:

- **Clean merges** (git merged them with no conflict) are pushed without asking, but only after the
  verify command (section 1) passes on each one. A clean merge that fails verify is not pushed: it
  is handed off like a conflict, and you fix it (section 4, `verify-failed`) — unless dev itself is
  red, which no merge commit can fix.
- **Conflicted branches** and **clean merges that failed verify** are handed off, fixed by you, and
  verified by you in a loop until `--continue`'s preview is clean; then you commit and push them
  (section 6) without asking. The passing verify is the gate, not a human.

Do not ask which branches, do not ask before the first run, do not stop mid-resolution to ask about a
hunk, and do not ask whether to push: resolve on your best judgement, flag doubtful hunks in the
report (section 4), and push.

## 1. Arguments and the verify command

The skill hands you `$ARGUMENTS` verbatim.

- **No version → `--all`.** Every open regular release branch.
- `<version,...>` → the CLI's `--versions <list>`. Always pass `--all` or `--versions`: without
  either the CLI exits 2 with `argument_required`.
- `--verify <cmd>` → overrides the default verify below.

To see which release labels exist (read-only and pre-approved):

```
infra-kit release list --json --agent
```

**Verify command (`V`).** When `$ARGUMENTS` has no `--verify`: if the "Root `qa` script" line above
says `present`, `V` is `pnpm run qa`; otherwise `V` is empty and only the CLI's built-in
frozen-lockfile install check runs. It is passed differently to the two phases, because the
clean-merge phase runs in a fresh scratch checkout with no `node_modules`, while `--continue`
installs before verifying on its own:

- first run (section 2): `--verify='pnpm install --frozen-lockfile && V'` (or bare `--verify` when
  `V` is empty);
- every `--continue` (sections 5–6): `--verify='V'` (omitted when `V` is empty).

Pass the same `--verify` value on every `--continue` call of a run: the CLI reuses a passing verify
only for the same tree and the same command, so changing it re-runs the whole suite.

## 2. The first run — clean merges pushed, conflicts handed off

1. **Preview.** `infra-kit release merge-dev (--all | --versions X) --keep-conflicts --verify='…'
--json --agent` exits 2 with `{"status": "confirmation_required", "plan", "rerun", …}`. Print
   `plan.entries` as a short table for the human's information — **clean**, **lockfile-only**,
   **code conflict** with its `conflictPaths`, **hook-failed/error**, **skipped** — and continue
   without waiting.
2. **Run.** Execute exactly the `rerun` given, `--yes` appended, unchanged. This verifies and
   atomically pushes every clean branch that passed, and for each conflicted branch — and each
   clean merge that failed verify — creates a resolution worktree at
   `<root>-worktrees/merge-dev/<branch-slug>` — detached, mid-merge, with a state file recording
   `baseSha`, `devSha` and `conflictPaths` (or `editablePaths`).
3. **Exit 1 with parseable JSON `results` is the expected hand-off, not a failure** — the CLI exits 1
   whenever a branch was handed off, so CI sees an incomplete run. Exit 1 with
   `{"status": "error", "message"}` (no `results`) is an unexpected failure: relay `message` and stop.
   Non-JSON stdout, or exit 1 with no JSON (an older CLI), is a crash: stop and show stderr.

Nothing in section 2 is retried. `hook-failed`, `error`, a clean `push-aborted`, and a
`verify-failed` row **without** a `resolution` (a fast-forward — dev itself fails verify — or a
hand-off that could not be built, its cause after `hand-off:` in `reason`) go into the final report
(section 8) with the CLI's `reason` verbatim. A `verify-failed` row **with** a `resolution` is a
hand-off like any other.

**Resolution states**, per handed-off branch's `resolution.state`:

| State           | Meaning                                                     | What you do                                                                                                              |
| --------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `needs-agent`   | A real conflict outside the lockfile.                       | Resolve it — section 4.                                                                                                  |
| `lockfile-only` | The only conflict is `pnpm-lock.yaml`.                      | No editing; go straight to section 5 — the CLI merges the lockfile itself.                                               |
| `verify-failed` | A clean merge whose verify failed; `conflictPaths` is `[]`. | Fix it within `editablePaths` — section 4, last part.                                                                    |
| `exists`        | A hand-off for this branch was left unfinished by a run.    | Resume it with `--continue` (section 5) as if you had just handed it off — its scope is `editablePaths` when it has one. |

## 3. Permissions

`<root>-worktrees/merge-dev/` is outside the launch directory. `infra-kit setup` puts the `Read` and
`Edit` allow rules for it in the repo's `.claude/settings.json`, so edits there do not prompt. Use the
`Read`, `Edit` and `Write` tools for every resolution edit, not `sed` or a heredoc through `Bash`: the
rules do not cover `Bash`. Never ask the human to run `/add-dir`. If `.claude/settings.json` has no such
rules, carry on, and name `infra-kit setup` once in the final report as the fix.

## 4. Resolving conflicts in the worktree

Before editing a `needs-agent` hand-off, run the read-only `git -C <worktreePath> rev-parse -q
--verify AUTO_MERGE` (a `verify-failed` one has none: git writes it only for a conflict). If it is
missing, that worktree's git is below the floor — report the branch as blocked with the manual fallback
(section 9) and move to the next branch.

Inside `worktreePath`:

- Edit or delete **only** paths in `conflictPaths`, and never `pnpm-lock.yaml` — the CLI rebuilds it
  from dev's side inside `--continue`. **Never run `pnpm` yourself while the lockfile has conflict
  markers**: pnpm silently re-resolves the whole tree and can bump ranged dependencies.
- Run **no mutating git command** — no `add`, `commit`, `merge --continue`, `checkout --`, `reset`,
  `stash`. The CLI stages, commits and pushes; you only edit files on disk.
- Read freely for context: `git show :1:<path>` / `:2:<path>` / `:3:<path>` (base/ours/theirs),
  `git log origin/dev -- <path>`, `git log <baseSha> -- <path>`, `git diff`, and the surrounding code
  and tests.
- Resolve **hunk by hunk**; on a real code conflict never take one side wholesale. Prefer keeping
  both intents: the release branch's fix and dev's change. A modify/delete conflict is resolved by
  explicitly keeping or removing the file.
- Keep one line per file for the report: which side won each hunk and why.
- **A hunk that needs a product decision** (both sides changed behaviour in incompatible ways): pick
  the reading most consistent with the release branch's purpose, and mark the file
  **⚠ needs review** with the question in one sentence. Do not stop to ask.

**A `verify-failed` hand-off** has no markers: git merged it cleanly, and the row's `reason` is the
tail of the failing verify. Its scope is `resolution.editablePaths` (every path either side changed
since the merge base, never `pnpm-lock.yaml`) instead of `conflictPaths`; every other rule above
holds. The lockfile stays git's merge of it unless both sides changed it or you edit a
`package.json`; then the CLI rebuilds it from dev on every `--continue` (`lockfileMerged: true`
in the row — name it in the report line). Either way you never edit it. First decide whose failure
it is; the three readings are exclusive:

- **the environment failed** — the failure names no file of ours: a registry or network error,
  `ENOSPC`, out of memory, a timeout, `command not found`. Edit nothing. `--abort` the hand-off
  (section 7) and report the line verbatim, next step "re-run once the environment is back".
- **dev is red** — any fast-forward row in the same run also failed verify (conclusive: there dev
  is the whole tree), or the failure sits in a file only dev's side changed (`git -C <worktreePath>
diff --name-only <baseSha>...<devSha>`) and names nothing the release side changed (`git -C
<worktreePath> diff --name-only <devSha>...<baseSha>`) — a dev file failing on a type, export or
  config the release changed is **the merge is red**. Do not fix dev's failure in the merges, where
  the fix would never reach dev, and do not leave the hand-offs: each one pins the red dev commit,
  so a later run would only resume it. `--abort` them (section 7) and report it once as **dev is
  red** with the failing line, next step "fix on dev, then re-run".
- **the merge is red** — a semantic conflict: dev's change and the release branch's change break
  each other with no textual overlap (a renamed export the release still calls, a changed type the
  release still passes). Fix it within `editablePaths`, keeping both intents as for a conflict, and
  keep one report line per edited file.

A fix makes the merged code work; it never makes the check quiet. Do not delete, skip or `.only` a
test, weaken an assertion, edit lint, `tsconfig` or CI config to silence a failure, or revert one
side's change wholesale. When nothing short of that turns verify green, stop the branch and report
it blocked with the failing output; a judgement call you did make goes in the report as
**⚠ needs review**.

Work through every `needs-agent` and `verify-failed` branch; branches are independent, so one that
stays blocked never holds the others back.

## 5. The fix loop — `--continue` preview

After each round of edits, run `infra-kit release merge-dev --continue --versions <b…> --verify='V'
--json --agent`. It stages, scope-checks, rebuilds the lockfile, runs the install check and `V`, and
exits 2 with a clean preview or a `blocked` row. Act on the code:

- `unmerged-paths`, `markers-remaining`: finish the named paths, preview again.
- `verify-failed`: read `reason` (the tail of the failing command's output). When the failure is in
  a conflicted path, or caused by how you resolved one (a type error, a lint error, a failing test
  touching the merged code), fix it in the conflicted paths — `editablePaths` for a `verify-failed`
  hand-off — and preview again. When the fix would need a file outside that scope, the hand-off
  cannot carry it: stop this branch and report it as blocked with the failing output and the
  manual fallback (section 9).
- `out-of-scope-edit`: you touched a path outside the scope (`conflictPaths`, or `editablePaths`)
  — revert that edit by hand (edit the file back; no git command), preview again.
- `tree-changed` on `pnpm-lock.yaml` saying **the registry moved**: the CLI already rebuilt it —
  preview again.
- `verify-mutated-tree`, `parents-mismatch`, any other `tree-changed`, `git-too-old`: stop this
  branch; report it with `--abort` plus a fresh hand-off, or the manual fallback (section 9), as the next step.

**Budget:** at most **5** blocked previews per branch. On the 6th, stop that branch and report it
blocked with the last `blocked` row — do not grind.

A preview that is clean has already run `V` on that exact tree; the `--yes` run reuses that result
(`verify.reused: true`) instead of running the suite again.

## 6. Commit and push — no stop

When every handed-off branch is either clean in its last preview or stopped, run each clean branch's
`rerun` verbatim (`--continue --tree <branch>=<treeSha> … --yes`), batched as the CLI gave it — do
not ask first. The CLI commits the merge, reuses the passing verify for that tree and pushes. Never
edit a `--tree` value, and never run `--yes` on a tree whose last preview was not clean: the `--tree`
binds the push to exactly the tree that passed verify.

**`tree-changed` on that run** means the tree moved after the clean preview: preview again (it counts
against the section 5 budget) and run the new `rerun` once it is clean. When its reason says a commit
hook rewrote the tree, that commit is never pushable — report it with `--abort` plus a fresh hand-off.

A **resolved** branch's `push-aborted` keeps its commit: the same `--continue` rerun resumes and
pushes that commit. Run it once more; report if it aborts a second time.

## 7. `--abort`

Only on the human's request, as the recorded next step in the report, or for a `verify-failed`
hand-off section 4 reads as **the environment failed** or **dev is red** — never otherwise on your
own initiative. It is confirm-gated: run the preview, show which worktrees and state files go, and run
the `rerun` with `--yes` on their "go" — for those two `verify-failed` readings, without asking,
since nothing is lost a re-run cannot rebuild. It deletes the worktree and state file only — no commit,
push or ref move.

## 8. Report

The report is where the human reviews your resolutions, after the push. Per resolved branch, list
your per-file lines from section 4 with every **⚠ needs review** question first, the `diffStat`, and
`lockfileMerged` with `lockfileDiffStat` (`vsDev` should show only what the release branch itself
added). Label hunks `rerere` pre-resolved **"rerere (recorded resolution)"**, never as your own work.

Then end with one markdown table, one row per branch, including skipped rows:

| Branch           | Result               | Commit / reason                        | Next step          |
| ---------------- | -------------------- | -------------------------------------- | ------------------ |
| `release/v1.2.3` | ✅ pushed (clean)    | `a1b2c3d`                              | —                  |
| `release/v1.2.4` | ✅ pushed (resolved) | `e4f5a6b` · 2 files, 1 ⚠               | —                  |
| `release/v1.3.0` | ⏸ blocked            | `verify-failed`: needs `src/other.ts`  | manual fallback    |
| `release/v1.4.0` | ❌ dev is red        | `pnpm run qa` — the first failing line | fix on dev, re-run |
| `release/v1.1.9` | ⏭ skipped            | hotfix (targets main)                  | —                  |

`Result` is the row's own `status` from `results` (`merged`/`fast-forward`/`up-to-date` count as
pushed or already there). Below the table, one line of totals. Never report a branch as merged on
the strength of exit 0 alone; read its own row in `results`.

## 9. The manual fallback

For a branch the hand-off cannot carry (`git-too-old`, a repeated `verify-mutated-tree` /
`parents-mismatch`, or a fix that needs a file outside `conflictPaths` / `editablePaths`). Every
step is the **human's**, in their own terminal:

1. `infra-kit worktrees add <release>` for a normal worktree of the release branch.
2. Merge `origin/dev` there, resolve, commit.
3. Push the release branch.

## 10. What not to do

- Do not run `git merge`, `git commit`, `git push` or `gh` for any part of this flow.
- Do not read exit 2 `confirmation_required`, or exit 1 with hand-off JSON, as a failure.
- Do not edit outside `resolution.conflictPaths` (`resolution.editablePaths` for `verify-failed`),
  and never edit `pnpm-lock.yaml`.
- Do not fix dev's own failure inside a merge — `--abort` it and report **dev is red** instead.
- Do not make verify green by deleting, skipping or loosening a test or a check.
- Do not run `pnpm` in a resolution worktree while `pnpm-lock.yaml` carries conflict markers.
- Do not ask whether to push — not for clean merges, not for resolved ones.
- Do not run `--yes` on a `--continue` whose last preview was not clean.
- Do not retry `hook-failed`, `git-too-old`, a clean branch's `push-aborted`, or a `verify-failed`
  row that carries no `resolution`.
- Do not exceed the section 5 budget.
