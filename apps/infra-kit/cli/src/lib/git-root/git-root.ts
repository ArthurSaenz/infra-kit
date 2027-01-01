import os from 'node:os'

import { getProjectRoot } from 'src/integrations/git'

/**
 * The git toplevel, or `null` when there is no root safe to write into — a failed resolve,
 * a blank resolve, or `$HOME`.
 *
 * SILENT, and that is load-bearing: this answers a question, it does not narrate a decision.
 * `doctor` consults it read-only to decide whether the `Agent allowlist` row is answerable, and
 * a predicate that logs made a read-only command print `initCore`'s "Skipped …" line — first, above
 * its own report header — in every non-git directory and in `$HOME`. Writers announce through
 * `resolveGitRootForWrites` (`commands/setup/init/agent-files`); a new reader gets silence by default, which is the safe
 * direction for a default to fail in.
 *
 * Worktree-local by design: Claude Code reads `.mcp.json` and `.claude/settings.json` from
 * the session cwd, and sessions do run in worktrees, so `getMainRepoRoot` would write config
 * a worktree session never reads.
 *
 * @example
 * const root = await resolveGitRoot()
 * // => '/Users/me/projects/api'   (or null, and nothing is logged)
 */
export const resolveGitRoot = async (): Promise<string | null> => {
  let resolved: string

  try {
    resolved = await getProjectRoot()
  } catch {
    return null
  }

  const root = resolved.trim()

  // Blank is a failed resolve by contract, not a lenient case. `getProjectRoot` is
  // `result.stdout.trim()` and rejects only when the shell-out itself fails, so empty
  // stdout resolves as `''` — and `''` is not merely an invalid root but a cwd-relative
  // one: every `path.join('', x)` silently targets `process.cwd()`, and `'' !== homedir()`
  // means the home check below would pass it.
  //
  // `$HOME` is checked here because "inside a git repo" does not protect the home
  // directory: anyone who git-manages their dotfiles has a repo there, and this is all
  // that stands between that and a `.claude/` directory written into it.
  if (root === '' || root === os.homedir()) return null

  return root
}
