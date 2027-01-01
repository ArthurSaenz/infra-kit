import { $ } from 'zx'

export const readHeadSha = async (cwd?: string): Promise<string> => {
  const head = await $({ quiet: true, ...(cwd === undefined ? {} : { cwd }) })`git rev-parse HEAD`

  return head.stdout.trim()
}

/** An empty commit with an empty message, so that a new branch has something to open a PR for. */
export const createEmptyCommit = async (): Promise<void> => {
  await $({ quiet: true })`git commit --allow-empty-message --allow-empty --message ''`
}

interface ReadCommitLogOptions {
  cwd: string
  /** ISO date; older commits are left out. */
  since: string
  /** A `--format=…` argument; the caller parses what it prints. */
  format: string
}

/** The log of HEAD without merges, with the files of each commit, newest first. */
export const readCommitLog = async ({ cwd, since, format }: ReadCommitLogOptions): Promise<string> => {
  const sinceArg = `--since=${since}`
  const log = await $({ cwd, quiet: true })`git log --no-merges --name-only ${sinceArg} ${format}`

  return log.stdout
}

/** Tracked text files with a line that matches the extended regular expression. */
export const grepTrackedFiles = async (cwd: string, pattern: string): Promise<string[]> => {
  const found = await $({ cwd, quiet: true, nothrow: true })`git grep -lIzE ${pattern}`

  return found.stdout.split('\0').filter(Boolean)
}
