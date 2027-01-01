import fs from 'node:fs'
import process from 'node:process'

import { launchAgentPath } from 'src/integrations/launchd'
import { resolveAgentModeSource } from 'src/lib/agent-mode'

import { realDaemonDeps } from './daemon-deps'
import type { DaemonDeps } from './daemon-deps'

/** A healthy daemon answers in a few milliseconds; a command must not wait long for one that hangs. */
const ANSWER_TIMEOUT_MS = 500

const DOWN_LINE = 'The infra-kit machine daemon is installed but does not answer. Run: infra-kit doctor'

/** They report on the daemon or replace it themselves. */
const SILENT_COMMANDS: ReadonlySet<string> = new Set(['setup', 'doctor', 'daemon-remove'])

export interface DownNoticeInput {
  /** Full `process.argv`. */
  argv: readonly string[]
  env: NodeJS.ProcessEnv
  stdinIsTTY: boolean
  stderrIsTTY: boolean
}

const hasReader = ({ argv, env, stdinIsTTY, stderrIsTTY }: DownNoticeInput): boolean => {
  if (!stdinIsTTY || !stderrIsTTY || argv.includes('--json')) return false
  if (resolveAgentModeSource({ env, stdinIsTTY, flag: argv.includes('--agent') }) !== null) return false

  return !argv.slice(2).some((word) => {
    return SILENT_COMMANDS.has(word)
  })
}

/** The user switched it off, or it has no login session to run in. Asked only once the daemon is silent. */
const hasReasonToBeDown = async ({ launchctl, label }: DaemonDeps): Promise<boolean> => {
  try {
    return !(await launchctl.print(label)).session || (await launchctl.readDisabled(label))
  } catch {
    return false
  }
}

/**
 * The line an interactive command prints when the daemon is installed but down, else null. A machine without
 * the daemon pays one file lookup. Never throws.
 */
export const daemonDownLine = async (
  input: DownNoticeInput = {
    argv: process.argv,
    env: process.env,
    stdinIsTTY: process.stdin.isTTY === true,
    stderrIsTTY: process.stderr.isTTY === true,
  },
  deps: DaemonDeps = realDaemonDeps(),
): Promise<string | null> => {
  if (deps.platform !== 'darwin' || !hasReader(input)) return null
  if (!fs.existsSync(launchAgentPath(deps.home, deps.label))) return null

  try {
    await deps.readHealth(ANSWER_TIMEOUT_MS)

    return null
  } catch {
    return (await hasReasonToBeDown(deps)) ? null : DOWN_LINE
  }
}
