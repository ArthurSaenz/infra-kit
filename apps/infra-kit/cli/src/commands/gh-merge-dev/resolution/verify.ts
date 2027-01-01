import { runShellCommand } from 'src/lib/quiet-shell'

import { verifyFailureReason } from '../merge-run'
import type { VerifyResult } from './types'

/** The mandatory check before any resolution commit; it also creates the `node_modules` hooks need. */
const INSTALL_CHECK_COMMAND = 'pnpm install --frozen-lockfile --ignore-scripts'

// An extra verify runs the repo's own code (a `qa`, a build), which needs what install scripts
// generate; the tree check after verify still catches a script that rewrites a tracked file.
const INSTALL_FOR_EXTRA_VERIFY = 'pnpm install --frozen-lockfile'

/** A hand-off's own verify minus the install `verifyCommand` already runs first. */
export const withoutInstall = (command: string | undefined): string | undefined => {
  const prefix = `${INSTALL_FOR_EXTRA_VERIFY} && `

  if (command === INSTALL_FOR_EXTRA_VERIFY) return undefined

  return command?.startsWith(prefix) ? command.slice(prefix.length) : command
}

export const verifyCommand = (extra: string | undefined): string => {
  return extra ? `${INSTALL_FOR_EXTRA_VERIFY} && ${extra}` : INSTALL_CHECK_COMMAND
}

export const runVerify = async (cwd: string, command: string): Promise<VerifyResult> => {
  try {
    await runShellCommand(cwd, command)

    return { command, ok: true }
  } catch (error) {
    return { command, ok: false, reason: verifyFailureReason(error) }
  }
}
