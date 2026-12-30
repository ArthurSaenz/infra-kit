import { logger } from 'src/lib/logger'
import { shellQuote } from 'src/lib/shell-quote'

/** Which of `initCore`'s steps an {@link InitStep} reports on. */
export type InitStepName =
  | 'chrome'
  | 'guidance'
  | 'mcp-proxies'
  | 'mcp-server'
  | 'migrations'
  | 'plugin-pointer'
  | 'prod-name'
  | 'project-config'
  | 'shell'
  | 'token-perms'
  | 'user-config'
  | 'worktrees'
  | 'zshrc'
  | 'zshenv'

/**
 * What a step did.
 *
 * `written` changed something; `unchanged` ran and changed nothing of its own (the migrators print
 * their own conversion lines, so their step reports `unchanged`); `skipped` did not run; `manual` was
 * not run by the CLI, and the message carries the command a human runs instead; `warned` is a
 * best-effort failure that did not stop the run; `failed` is a step that threw and ended the init half.
 *
 * `manual` is a member here rather than a label a caller derives, so the `--json` payload names it:
 * an agent reading `skipped` could not tell "nothing to do" from "a human has to run this".
 */
export type InitOutcome = 'failed' | 'manual' | 'skipped' | 'unchanged' | 'warned' | 'written'

/**
 * One reportable thing `initCore` did, in the order it did it.
 *
 * Required rather than cosmetic: a `--json` caller reads stdout alone, so a `setup` reporting only
 * through `logger` (stderr) would perform ~8 local writes and hand the agent nothing about any of them.
 */
export interface InitStep {
  step: InitStepName
  outcome: InitOutcome
  message: string
}

/**
 * How the CLI prints an entry — carried rather than derived from `outcome`, because the two disagree:
 * a guidance file whose write FAILED prints at `info` (it is one row of a per-file list) while the
 * "N files could not be written" summary prints at `warn`. Deriving the level from the outcome would
 * move one of those lines to another stream, which is exactly the byte difference this refactor may
 * not introduce.
 *
 * `silent` lands in the `--json` report and prints nothing, because the library that performed the
 * step already printed its own line — printing here would double every one of them.
 */
type InitLevel = 'debug' | 'info' | 'silent' | 'warn'

export interface InitEntry extends InitStep {
  level: InitLevel
}

export type InitReport = InitEntry[]

/** Notified as each entry happens, so a caller prints in step order instead of in a trailing block. */
export type InitStepSink = (entry: InitEntry) => void

/** `initCore`'s internal accumulator, handed to the steps that must report as they go. */
export type InitStepRecorder = (...entries: InitEntry[]) => void

/**
 * Tags a throwing step with the step it threw in.
 *
 * The tag exists for `setup`, the only caller: it catches this, records the step as `failed`, and goes
 * on to its dependency half rather than losing the run to one failed local write. Nothing unwraps it
 * back to the bare reason any more — the standalone command that used to do that is gone — so a caller
 * that lets it escape surfaces the step name too, which is strictly more than the old CLI printed.
 */
export class InitStepError extends Error {
  constructor(
    readonly step: InitStepName,
    readonly reason: unknown,
  ) {
    super(reason instanceof Error ? reason.message : String(reason), { cause: reason })
    this.name = 'InitStepError'
  }
}

/**
 * `initCore`'s closing line.
 *
 * Exported so `setup` can hold this ONE entry back and print it after its dependency half, which is
 * where the reminder belongs when both halves run — without pattern-matching a message it does not own.
 */
export const SHELL_ACTIVATION_REMINDER = 'Run `source ~/.zshrc` or open a new terminal to activate.'

/**
 * The one place an {@link InitEntry} becomes a log line.
 *
 * `setup` does not stream entries (its end table carries them), so the only callers are the init
 * suites, which assert each step's line through the logger. It stays here rather than in a test helper
 * so those suites keep reading the production mapping of `level` to stream.
 */
export const logInitEntry = (entry: InitEntry): void => {
  if (entry.level === 'silent') return

  if (entry.level === 'warn') {
    logger.warn(entry.message)

    return
  }

  if (entry.level === 'debug') {
    logger.debug({ msg: entry.message })

    return
  }

  logger.info(entry.message)
}

/**
 * The command that makes the write an unattended run withheld — runnable from any directory, because
 * whoever reads it (the next interactive command's notice, `auto-setup.log`) is rarely inside `root`.
 *
 * @example
 * rerunSetupCommand('/Users/me/projects/api') // => 'cd /Users/me/projects/api && infra-kit setup --skip-tools'
 */
export const rerunSetupCommand = (root: string): string => {
  return `cd ${shellQuote(root)} && infra-kit setup --skip-tools`
}

/** A tracked-file write `setup --unattended` did not make: `manual`, with the rerun as the command. */
export const withheldWriteEntry = (
  step: InitStepName,
  root: string,
  relative: string,
  what: readonly string[],
): InitEntry => {
  return {
    step,
    outcome: 'manual',
    message: `${relative} needs ${what.join(', ')} — left for a human to commit; run: ${rerunSetupCommand(root)}`,
    level: 'info',
  }
}
