---
name: doctor
description: Diagnose an infra-kit setup — the CLI health report plus the checks only a live session can make.
allowed-tools: Read, mcp__claude-in-chrome__list_connected_browsers, Bash(infra-kit doctor), Bash(infra-kit version --json*), Bash(node "${CLAUDE_PLUGIN_ROOT}"/skills/doctor/scripts/session-probe.mjs *)
---

# infra-kit doctor

CLI on PATH: !`zsh -c 'infra-kit version --json' 2>/dev/null || echo '{"error":"infra-kit not on PATH"}'`

Two halves. The CLI reports host state; this skill adds what only a running session can see, and
never restates a check the CLI already makes.

**cwd.** Every call runs from the directory Claude Code was launched in — the repo root. If the shell
was `cd`'d elsewhere, `cd` back first (the CLI also accepts `-C <dir>`).

## Step 0 — read the environment before the report

**The CLI on `PATH`, and its version.** The block above is the first finding. `{"error": …}` means no
`infra-kit` on `PATH`; a `version` below `0.8.0` means a CLI that predates the skills-only plugin.
Either way say so **first** and name the fix — `pnpm add -g infra-kit@<version>` with the version
`pnpm view infra-kit version` prints (a bare `@latest` can reinstall the cached old one), or
`infra-kit setup` from the human's own terminal — then go on: the report in step 1 comes from whatever
CLI is there (or from none), and step 2 needs no CLI at all.

Check whether `CLAUDE_CONFIG_DIR` is set. The infra-kit CLI does not honour it — it always reads
`~/.claude` — so when that variable is set and points elsewhere, the CLI's plugin-related rows
describe a directory the user is not using. Say so **before** printing the report in step 1, not
after: a caveat that arrives afterwards lands once the reader has already believed the wrong rows.

The probe in step 2 reports this too. Reading it early is the point.

## Step 1 — run the CLI report and show it verbatim

Resolve the binary, first hit wins:

1. `infra-kit` on `PATH` — the normal case; consumer repos run a global install.
2. `node <repo>/apps/infra-kit/cli/dist/cli.js` when that file exists — a working copy of the CLI.

Never use `pnpm exec`: it sets `npm_*` variables that change behaviour, and in a repo with no local
install it resolves a different binary than the one being diagnosed.

```
infra-kit doctor
```

**Show it to the human as Markdown tables, transcribed from this run's output.** The terminal
output is wrapped to a fixed width, and it reads as broken text in the chat. The report is already
grouped into sections and rolled up, and every failing line carries its own fix, so you copy it and
add nothing:

- Per section, one bold line with the section label and its rollup, exactly as printed. Under it goes
  a table with the columns `|   | Check | Result |`.
- One table row per report row, in printed order: the marker as printed (`✓` `✗` `!` `-`), the name,
  and the message. A message the terminal wrapped onto indented continuation lines is joined back
  into one cell with single spaces. Escape a literal `|` as `\|`.
- After the last section, the totals line as printed.
- When the output ends with a `To fix, run:` block, copy it after the totals as one fenced `bash`
  block: each line after that heading goes in exactly as printed, one per line, in printed order.
  Never put one of those lines into a table cell. A cell wraps, and a wrapped command does not survive
  copy-paste. The block exists so the human can copy it whole.

Transcribe; never compose. Every row goes in, the passing ones too, and you drop, merge, reorder
and reword nothing. The rows come from **this** output, never from memory or an earlier run. A
table built any other way is a second copy of a list this skill does not own, and that copy goes
stale silently. If the output does not have this shape (a crash, a stack trace, an unknown flag),
show it unchanged in a code fence.

**The exit rule.** The CLI exits 1 only when the plugin is not installed for the current project, and
for no other finding. That is a diagnosis, not a broken command — it is exactly the machine someone
runs this on — so never report it as a tool failure. A skipped row is a check that could not run
here: it is neither a pass nor a failure.

If neither binary resolves, do **not** stop. Say the CLI half is unavailable and why, then run
step 2 anyway: it needs nothing from the CLI, so it still works on the machine where the CLI is the
thing that is broken.

## Step 2 — run the session probe

```
node "${CLAUDE_PLUGIN_ROOT}"/skills/doctor/scripts/session-probe.mjs <plugin-root>
```

If `${CLAUDE_PLUGIN_ROOT}` is empty in the shell, substitute this skill's own base directory with
the trailing `/skills/doctor` removed, and pass it as the argument. The variable is reliably
substituted for hooks, not for shell commands, so treating it as always-set is how this breaks.

The probe answers five questions the CLI cannot, because each compares against the **live session**:
which tree this session loaded, whether that matches what Claude Code recorded, whether a newer
version is sitting in the cache, whether the loaded skills tree is intact, and whether the config
directory is the one the CLI assumes.

It prints in the same chrome as the CLI report — a titled section, one marked row per check, the
rollup, a rule and a totals line. Show it as a table by the same step 1 rules, right after the CLI's
tables. It always exits 0.
Its findings are in its output.

## Step 2b — check the Claude in Chrome connection

The CLI can only see whether Chrome's native host is registered on disk. Whether an extension is
connected to this account right now is visible to a live session alone, so ask it: call
`mcp__claude-in-chrome__list_connected_browsers` (load it through tool search first if it is deferred).

Show the answer as one more table, `Session — Claude in Chrome`, one row per result below:

- `✓` — at least one browser is listed. Name each by its display name, and say which is `inUse`. A
  listed browser that is not `onThisComputer` (or not `isLocal`) is a `!`: browser skills will drive a
  Chrome on another machine.
- `✗` — the tool answers with an empty list. The extension is installed nowhere or signed in to a
  different account; the fix is opening Chrome and signing the extension in to this account.
- `-` — no `mcp__claude-in-chrome__*` tool exists in this session. Chrome integration is off here, which
  is a skip, not a failure: `/chrome` in Claude Code turns it on.

Count this row into the session half of the verdict in step 3. Only read the list: never select, switch
or open a browser or a tab from this skill.

## Step 3 — interpret

Open with one line, the combined verdict, computed from the two totals lines:
`CLI: N passed · N skipped · N failed · N warned | Session: …`, with the session half in the same
shape — the probe's totals plus the step 2b row. A count a totals line leaves out is zero; when the CLI half did not run, write
`CLI: unavailable`. This is the only figure the skill composes, and it copies no rows.

Then state the failing lines from both halves and what they mean together. Three combinations worth calling
out explicitly, because neither half says it alone:

- The CLI reports the plugin as installed, but the probe reports the loaded tree is not the recorded
  one. The records are right and the session is stale — it was started before the install.
- The CLI reports the Chrome native host as registered, but step 2b finds no connected browser. The
  host side is fine and the extension is not running or not signed in — never re-run `/chrome` for it.
  The reverse (a connected browser, a broken native host row) means an older wrapper still works for
  the running Chrome and breaks on its next start; `/chrome` rewrites it.
- The probe reports the loaded tree is intact, but the `/infra-kit:*` skills fail at their first
  `infra-kit …` call. The plugin is skills only; the CLI on `PATH` is the tool surface, so this is
  the step 0 finding — no CLI, or one below the floor — and the fix is the update command, not a
  plugin reinstall.

Then one check that only a live call can make:

```
infra-kit version --json --agent
```

Read its structured result:

- `repoRoot` must equal the directory this session runs in (`pwd`). When it does not, the shell was
  moved to another checkout — say which, and that every row above describes that one, and `cd`
  back to the launch directory (the cwd rule at the top) before any other `infra-kit` call.
- `version` is the CLI every skill in this plugin drives. Below `0.8.0` the skills' `--agent --json`
  contract is not there; say so with the update command.
- A repo whose `.mcp.json` still registers an `infra-kit` key is stale: the CLI's report says which
  and what to delete.

## Step 4 — offer fixes

Fixes are **listed, not run by this skill.** Give the exact command and let the person run it, so
the decision to change their machine is theirs and they see what it does first.

Every command you give goes in a fenced `bash` block, one command per line — never inline in a
sentence or a table cell. The block from step 1 already holds the CLI's own commands: point to it,
do not repeat it.

- Re-running `infra-kit setup` is the fix for most plugin, marketplace and guidance-block
  failures; the CLI's own lines name it where it applies.
- The CLI's repair flag (`--fix`) resolves the two things it knows how to repair, and refuses while
  a dev session is running. Its report says when it is worth running.
- Stale per-package guidance is regenerated by the audit command's fix mode.
- A leftover `infra-kit` key in the repo's `.mcp.json` is a hand edit in a PR: nothing serves that
  key any more, and a project-scope entry only spawns a server the skills never call. Never rewrite
  that file yourself.
- Anything the probe reports as drift, staleness or a truncated tree is fixed by reinstalling the
  plugin and restarting Claude Code. Restarting alone is enough when only the session is stale.
- A CLI below the floor is fixed by updating the global install, never by pinning the plugin back.

Ask before running anything that changes state, and run only what was agreed to.
