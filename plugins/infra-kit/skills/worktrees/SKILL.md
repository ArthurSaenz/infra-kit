---
name: worktrees
description: Start, list, or remove feature worktrees through the infra-kit CLI — create a feature/<name> branch with feature create (cut from dev, main or a release branch, pushed to origin), then open it in its own checkout under <root>-worktrees/feature/ with worktrees add, each behind the preview-then-approve protocol. Use when the user wants to start a feature in a separate worktree, resume one, or clean one up.
argument-hint: [<feature-name>] [--ticket <KEY>] [--base <dev|main|release>] [--no-push] [--remove]
allowed-tools: Bash(infra-kit worktrees list --json*), Bash(infra-kit release list --json*)
---

# worktrees — feature worktrees through infra-kit

CLI on PATH: !`zsh -c 'infra-kit version --json' 2>/dev/null || echo '{"error":"infra-kit not on PATH"}'`

The commands are `infra-kit feature create`, `infra-kit worktrees add`, `worktrees list` and
`worktrees remove`, each run through `Bash` with `--json --agent`.

**Version floor.** Read the block above first. On `{"error": …}`, or a `version` below `0.56.0`, tell
the human to update — `pnpm add -g infra-kit@<version>` with the version `pnpm view infra-kit version`
prints (a bare `@latest` can reinstall the cached old one), or `infra-kit setup` from their terminal —
and stop. An older CLI has no `feature create`, and its `worktrees add` still cuts branches.

**cwd.** `worktrees add`, `list` and `remove --feature` run from the main checkout — the directory
Claude Code was launched in. If the shell was `cd`'d elsewhere, `cd` back first (the CLI also accepts
`-C <dir>`); those calls refuse from inside a linked worktree. `feature create` runs anywhere in the
repo: from a linked worktree its `next` argv starts with `-C <main checkout>`. `remove --self` is the
exception (section 5).

**Not by hand, not `EnterWorktree`.** A raw `git worktree add` is blocked by this repo's hooks, and
Claude Code's built-in `EnterWorktree` makes its own worktree under `.claude/worktrees/` that
infra-kit knows nothing about. Both skip `pnpm install`, the editor and Orca wiring, and the
`feature/` layout that `ik dev`, `list` and `remove` rely on.

## 1. What a feature worktree is

Two steps, two commands:

- **`feature create`** makes the branch. `checkout v2` becomes `feature/checkout-v2`: the name is
  lower-cased into a slug. A ticket key typed upper-case at the start (`ABC-123 checkout v2`), or
  passed as `--ticket abc-123`, keeps its case: `feature/ABC-123-checkout-v2`. The branch is cut from
  `origin/<base>` and **pushed to origin by default** (`git push -u origin <branch>`), so other
  machines can open it. `--no-push` keeps it local. It never switches branches and never makes a
  worktree.
- **`worktrees add --feature <name>`** opens an EXISTING branch, local or on `origin`, at
  `<root>-worktrees/feature/<name>`, with `pnpm install` already run in it. The name matches
  case-insensitively and the `feature/` prefix is optional. It never creates a branch: a name with no
  branch is refused (`feature_branch_missing`), with the `feature create` argv for each missing name.

`--base` belongs to `feature create` only. It is `dev` by default, or `main` in a repo whose
`infra-kit.json` sets `"gitFlow": "main"` (there `--base dev` is refused) or that has no `dev`.
`--base main` and any release branch work too: `1.4.0`, `release/v1.4.0`, or a named release such as
`checkout-redesign`. A base missing from `origin` is refused before anything is created.
`worktrees add --base` is refused (`base_moved`).

## 2. Reading `$ARGUMENTS`

The bare token is the feature name. `--ticket`, `--base` and `--no-push` are passed to
`feature create`. `--remove` means section 5 instead of section 3. With no name, ask the human for
one — never invent it. To resume an existing branch, run the bare-`--feature` preview in section 3b:
it lists the branches that can be opened. Ask for a base only when they say the feature belongs to a
release; to offer the choices, list the open releases:

```
infra-kit release list --json --agent
```

## 3. Start: create, then open — each preview, approve, re-run

Both commands are mutating. **Without `--yes` neither changes anything.** Each run without `--yes`
exits 2 and prints `{"status": "confirmation_required", "message", "rerun": [...], …}`. **Exit 2 here
is not a failure.** Show `message` to the human. That is the approval moment.

**The approved run** runs exactly `infra-kit <rerun joined by spaces>` once the human says go,
changing nothing. The host prompts the human with the full argv, `--yes` included. Never add `--yes`
to a call the human has not seen. For a different name or base, do a fresh preview run. Do not edit
`rerun` by hand.

### 3a. Create the branch

**The preview run** is `infra-kit feature create <name> [--ticket <KEY>] [--base <b>] [--no-push] --json --agent`.
`message` names the branch, its base and whether it will be pushed:
`new branch from origin/dev, then pushed to origin`, or `…, local only (--no-push)`.

**The result** gives `branch`, `base`, `state` (`new`, or `exists_local` when an earlier unpushed
branch was only pushed now), `pushed` and `next` — the `worktrees add` argv that opens it. A branch
that already exists in any other shape is refused with exit 2 and a `reason`: `exists_remote` or
`exists_published` (open it with 3b instead), `upstream_gone`, `diverged`, `case_collision` (a branch
differing only in case exists), or `exists_local` under `--no-push`. Relay the reason; do not delete
or rename branches on your own. A failed push exits 1 with `status: "partial_failure"` and
`pushError`; the local branch is kept, and re-running the same create pushes it.

### 3b. Open it in a worktree

**The preview run** is `infra-kit <next joined by spaces> --json --agent` — that is
`infra-kit worktrees add --feature <branch> --json --agent`. Add `--orca` only when the human wants
the worktree opened in Orca panes. `message` names each branch as an `existing local branch` or
`existing remote branch`.

To resume a branch without a name, run `infra-kit worktrees add --feature --json --agent`: it
returns `argument_required` for `feature` with the openable branches (newest 30) as `choices`. Ask the
human to pick one, then do the preview run with it. An empty list exits 0 with nothing to open.

**The result.** `createdWorktrees` lists the branches opened, and `features[]` gives each `branch`,
`base` (the branch's upstream ref, or `''` when it has none) and `source` (`local` | `remote`). A name
that already has a worktree is skipped with nothing created. Report its path from `worktrees list`
instead. A target that did not end as a usable worktree is in `failedWorktrees[]` with a `stage` —
`add` (nothing was created) or `install` (the worktree exists, `pnpm install` failed in it; `reason`
names the path to run it in) — and the command exits 1 with `status: "partial_failure"` beside the
payload.

## 4. After opening it

The work happens **in the new worktree**, not in this session's checkout. Hooks, the plugin and
`ik dev` ports are all per-directory. Tell the human the path. The cleanest next step is a new
Claude Code session launched in that directory (an Orca pane if they passed `--orca`). If they want
this session to carry on there instead, use absolute paths under the worktree and run its commands
with `cd <path> && …` in the same `Bash` call.

## 5. List and remove

```
infra-kit worktrees list --json --agent
```

`features` lists the `feature/*` worktree branches. `worktrees` lists the release ones.

Removal is `infra-kit worktrees remove --feature <name> --json --agent`: the same preview → approve →
`rerun` protocol as section 3. Every name must be an active feature worktree, or nothing is removed.
The **branch and its commits survive**. What is lost is everything gitignored in the directory: a
hydrated `.env`, `node_modules`, `dist`. git refuses a worktree with uncommitted or untracked files,
and that branch comes back in `failedWorktrees`. Relay it, and do not force it.

To close the worktree this session runs in, run `infra-kit worktrees remove --self --json --agent`
from inside it: the same preview → approve → `rerun` protocol. The approved run hands the removal to
an Orca tab of the main checkout, which closes every tab of the worktree — this session included — so
finish your reply before approving.

## 6. What not to do

- Do not create or remove a worktree with `git worktree` or `EnterWorktree`.
- Do not choose the feature name or a release base for the human.
- Do not run any call carrying `--yes` that is not the `rerun` of a preview the human saw.
- Do not read exit 2 on `confirmation_required` as a failure, and do not retry it with `--yes` on
  your own.
- `feature create` pushes the new branch to origin by default — pass `--no-push` when the human wants
  it local. Do not open a PR unless the human asks.
