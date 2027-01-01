import { spawnSync } from 'node:child_process'
import process from 'node:process'

import { MARKETPLACE_NAME, MARKETPLACE_REPO, PLUGIN_KEY } from './names'

/**
 * @fileoverview
 *
 * The `claude` binary as a dependency: the argv this CLI hands it and the one seam through which it is
 * spawned. It must not import the logger, because the detached update
 * worker runs `claude plugin update` too, and that worker must stay a bundle of `node:child_process`
 * plus the cache writer — nothing that constructs a logger at import time.
 */

/** Trust the `claude` binary resolved from `PATH`; there is no configured path and none is wanted. */
export const CLAUDE_BIN = 'claude'

/**
 * Ceiling for any one `claude` invocation. `plugin install` clones a marketplace repo, so it is not
 * instant — but an `initCore` that hangs forever on a wedged network is worse than one that reports a
 * failed install step, and the user's remaining setup steps are behind this call.
 */
export const CLAUDE_TIMEOUT_MS = 120_000

/** The PATH probe. Cheapest command that fails loudly when the binary is absent. */
export const CLAUDE_VERSION_ARGV: readonly string[] = ['--version']

/**
 * `claude plugin update infra-kit@infra-kit --scope project -y`, as argv.
 *
 * Every flag is load-bearing (measured on Claude Code 2.1.270). Without `--scope project` the command
 * resolves USER scope from every cwd and fails "not installed at scope user" — while still refreshing
 * the marketplace clone as a side effect, so the failure looks like progress. `-y` is required when
 * stdio is not a TTY, which is every spawn from this CLI. WHICH project record the update advances is
 * decided by the command's cwd, not by any flag: callers pass `cwd: <recorded projectPath>`.
 */
export const PLUGIN_UPDATE_ARGV: readonly string[] = ['plugin', 'update', PLUGIN_KEY, '--scope', 'project', '-y']

/**
 * `claude plugin marketplace update infra-kit`, as argv: run before `plugin update`, so the update
 * compares against what `main` serves now and not against the marketplace clone of the last refresh.
 */
export const MARKETPLACE_UPDATE_ARGV: readonly string[] = ['plugin', 'marketplace', 'update', MARKETPLACE_NAME]

/** `claude plugin marketplace add ArthurSaenz/infra-kit`, as argv. */
export const MARKETPLACE_ADD_ARGV: readonly string[] = ['plugin', 'marketplace', 'add', MARKETPLACE_REPO]

/** `claude plugin install infra-kit@infra-kit --scope project`, as argv. Never the `user` scope. */
export const PLUGIN_INSTALL_ARGV: readonly string[] = ['plugin', 'install', PLUGIN_KEY, '--scope', 'project']

const commandText = (argv: readonly string[]): string => {
  return [CLAUDE_BIN, ...argv].join(' ')
}

/** Each plugin command as one line, for a caller that logs what it is about to run. */
export const CLAUDE_COMMAND_TEXT = {
  addMarketplace: commandText(MARKETPLACE_ADD_ARGV),
  updateMarketplace: commandText(MARKETPLACE_UPDATE_ARGV),
  installPlugin: commandText(PLUGIN_INSTALL_ARGV),
  updatePlugin: commandText(PLUGIN_UPDATE_ARGV),
} as const

/** One `claude` invocation. `cwd` matters: `--scope project` records the directory it ran in. */
export interface ClaudeCommand {
  args: readonly string[]
  cwd?: string
}

export interface ClaudeCommandResult {
  ok: boolean
  /** Diagnostic text from the command. Only read when `ok` is false. */
  output?: string
}

/** The injectable seam. Tests pass a fake so a suite never installs a plugin on the developer's machine. */
export type ClaudeRunner = (command: ClaudeCommand) => ClaudeCommandResult

/**
 * Run one `claude` command, capturing its output instead of inheriting the terminal.
 *
 * Captured, not inherited, because `initCore` renders its own progress: a raw `plugin install` transcript
 * dumped between two `INFO:` lines reads as a crash. The captured text is not discarded — its first
 * line is what the failure warning quotes.
 *
 * @example
 * defaultClaudeRunner({ args: ['--version'] }) // => { ok: true, output: '2.0.0 (Claude Code)' }
 */
export const defaultClaudeRunner: ClaudeRunner = (command) => {
  // PATH lookup is the point: `claude` is installed by its own installer to a location this CLI does
  // not know and must not guess, and "is it on PATH" is exactly the question step (b) asks.
  // eslint-disable-next-line sonarjs/no-os-command-from-path -- runs the user's own CLI, which only PATH can locate
  const result = spawnSync(CLAUDE_BIN, [...command.args], {
    cwd: command.cwd,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: CLAUDE_TIMEOUT_MS,
  })

  if (result.error !== undefined) return { ok: false, output: result.error.message }

  const output = `${result.stderr ?? ''}\n${result.stdout ?? ''}`.trim()

  return { ok: result.status === 0, output }
}

/** Whether `claude` is on PATH and answers. */
export const probeClaude = (run: ClaudeRunner = defaultClaudeRunner): boolean => {
  return run({ args: CLAUDE_VERSION_ARGV }).ok
}

export const addMarketplace = (run: ClaudeRunner = defaultClaudeRunner): ClaudeCommandResult => {
  return run({ args: MARKETPLACE_ADD_ARGV })
}

export const updateMarketplace = (run: ClaudeRunner = defaultClaudeRunner): ClaudeCommandResult => {
  return run({ args: MARKETPLACE_UPDATE_ARGV })
}

/** Installs the plugin for the project at `projectRoot`. */
export const installPlugin = (projectRoot: string, run: ClaudeRunner = defaultClaudeRunner): ClaudeCommandResult => {
  return run({ args: PLUGIN_INSTALL_ARGV, cwd: projectRoot })
}

/** Updates the plugin recorded for the project at `projectRoot`. */
export const updatePlugin = (projectRoot: string, run: ClaudeRunner = defaultClaudeRunner): ClaudeCommandResult => {
  return run({ args: PLUGIN_UPDATE_ARGV, cwd: projectRoot })
}

interface UpdatePluginSilentlyOptions {
  projectRoot: string
  env: NodeJS.ProcessEnv
  timeoutMs: number
  /** Injected by tests. */
  spawn?: typeof spawnSync
}

/**
 * The same update for a detached worker, which has nowhere to write and its own deadline. `missing` means
 * the binary or the directory is gone.
 */
export const updatePluginSilently = (options: UpdatePluginSilentlyOptions): 'ok' | 'missing' | 'failed' => {
  const { projectRoot, env, timeoutMs, spawn = spawnSync } = options

  const result = spawn(CLAUDE_BIN, [...PLUGIN_UPDATE_ARGV], {
    cwd: projectRoot,
    stdio: 'ignore',
    shell: process.platform === 'win32',
    env,
    timeout: timeoutMs,
    windowsHide: true,
  })

  if (result.error) return (result.error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'failed'

  return result.signal === null && result.status === 0 ? 'ok' : 'failed'
}
