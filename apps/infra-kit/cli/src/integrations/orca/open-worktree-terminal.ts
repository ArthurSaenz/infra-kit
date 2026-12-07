import { setTimeout as sleep } from 'node:timers/promises'

import { OrcaError, runOrca } from './run-orca'

/**
 * Shared per batch (one `worktrees add --all`): a fresh worktree
 * that `git worktree add` created milliseconds ago may not be selectable yet, so
 * `terminal create` is retried on `selector_not_found`. The cause of an
 * exhaustion (Orca not scanning the repo) is per-repo, so after the first one the
 * remaining targets attempt once — worst case `1 × budget + (N−1) × 0`.
 */
export interface OrcaOpenPoll {
  attempts: number
  delayMs: number
  exhausted: boolean
}

const DEFAULT_POLL_ATTEMPTS = 3
const DEFAULT_POLL_DELAY_MS = 300

export const createOrcaOpenPoll = (
  overrides: Partial<Pick<OrcaOpenPoll, 'attempts' | 'delayMs'>> = {},
): OrcaOpenPoll => {
  return {
    attempts: overrides.attempts ?? DEFAULT_POLL_ATTEMPTS,
    delayMs: overrides.delayMs ?? DEFAULT_POLL_DELAY_MS,
    exhausted: false,
  }
}

interface OpenOrcaWorktreeTerminalArgs {
  cwd: string
  title: string
  /**
   * `--focus` steals the window; callers pass `false` on every multi-branch
   * `worktrees add` fan-out. It must also stay `false` on a row the sidebar hides —
   * there `--focus` times out after ~10 s (docs/orca-cli-findings.md, axis 1).
   */
  focus: boolean
  poll?: OrcaOpenPoll
}

export interface OrcaTerminalCreateResult {
  terminal: { handle: string }
}

export interface OrcaTerminalSplitResult {
  split: { handle: string }
}

type CreateOutcome = { created: OrcaTerminalCreateResult } | { notSelectable: OrcaError }

const tryCreate = async (argv: string[]): Promise<CreateOutcome> => {
  try {
    return { created: await runOrca<OrcaTerminalCreateResult>(argv) }
  } catch (error) {
    if (error instanceof OrcaError && error.code === 'selector_not_found') {
      return { notSelectable: error }
    }

    throw error
  }
}

const createWithPoll = async (argv: string[], cwd: string, poll: OrcaOpenPoll): Promise<string> => {
  const attempts = poll.exhausted ? 1 : poll.attempts

  const schedule = Array.from({ length: attempts }, (_, index) => {
    return index + 1
  })

  let lastRefusal: OrcaError | undefined

  for (const attempt of schedule) {
    const outcome = await tryCreate(argv)

    if ('created' in outcome) {
      return outcome.created.terminal.handle
    }

    lastRefusal = outcome.notSelectable

    if (attempt < attempts) {
      await sleep(poll.delayMs)
    }
  }

  poll.exhausted = true

  throw new OrcaError({
    code: 'orca_worktree_not_selectable',
    message: `orca: worktree ${cwd} is not selectable after ${attempts} attempt(s): ${lastRefusal?.message ?? ''}`,
    data: { cwd, attempts, cause: lastRefusal?.data },
  })
}

/**
 * Opens one Orca tab for the worktree at `cwd` that starts a Claude Code session, and returns its
 * terminal handle.
 */
export const openOrcaWorktreeTerminal = async (args: OpenOrcaWorktreeTerminalArgs): Promise<string> => {
  const { cwd, title, focus, poll = createOrcaOpenPoll() } = args

  const createArgv = [
    'terminal',
    'create',
    '--worktree',
    `path:${cwd}`,
    '--title',
    title,
    '--command',
    'claude',
    ...(focus ? ['--focus'] : []),
  ]

  return createWithPoll(createArgv, cwd, poll)
}
