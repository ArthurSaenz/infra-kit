import type { GuidanceWrite } from 'src/lib/agent-guidance'

import { syncRepoGuidance } from '../agent-files'
import type { InitEntry } from '../init-report'

/**
 * The commands that refresh what drifted: `--root` for the root files, `--all` for the packages.
 * Named separately so a single-package repo is never told to run `--all`, which needs a workspace.
 */
const guidanceFixCommands = (drifted: GuidanceWrite[]): string[] => {
  const commands: string[] = []

  if (
    drifted.some((file) => {
      return file.type === undefined
    })
  ) {
    commands.push('infra-kit audit --fix --root')
  }

  if (
    drifted.some((file) => {
      return file.type !== undefined
    })
  ) {
    commands.push('infra-kit audit --fix --all')
  }

  return commands
}

/**
 * The guidance check's entries: one summary line, then — when anything drifted — the refresh
 * commands as `manual` entries (bare argv, so the report's note is copyable).
 *
 * `setup` never rewrites these files: it is meant to be re-run routinely to confirm the machine's
 * state, and a committed-file diff on every CLI upgrade made it an edit instead of a check.
 */
const guidanceEntries = (version: string, planned: GuidanceWrite[]): InitEntry[] => {
  const failed = planned.filter((file) => {
    return file.action === 'failed'
  })

  const drifted = planned.filter((file) => {
    return file.action !== 'unchanged' && file.action !== 'failed'
  })

  const entries: InitEntry[] = []

  if (drifted.length === 0) {
    entries.push({
      step: 'guidance',
      outcome: 'unchanged',
      message: `Agent-instruction files current (infra-kit ${version})`,
      level: 'info',
    })
  } else {
    entries.push(
      {
        step: 'guidance',
        outcome: 'skipped',
        message: `${drifted.length} agent-instruction files differ from infra-kit ${version} — setup does not rewrite them; run:`,
        level: 'info',
      },
      ...guidanceFixCommands(drifted).map((command): InitEntry => {
        return { step: 'guidance', outcome: 'manual', message: command, level: 'info' }
      }),
    )
  }

  if (failed.length > 0) {
    entries.push({
      step: 'guidance',
      outcome: 'warned',
      message: `${failed.length} agent-instruction files could not be checked — run: infra-kit audit --root && infra-kit audit --all`,
      level: 'warn',
    })
  }

  return entries
}

/**
 * `initCore`'s agent-guidance step: dry-run the repo-wide sync — the root block AND every workspace
 * package's — and report what it would change, writing nothing. Continue-and-report:
 * `syncRepoGuidance` never throws, and an unreadable file arrives as `action: 'failed'`.
 *
 * @example
 * await checkAgentGuidance()
 * // INFO: 2 agent-instruction files differ from infra-kit 0.4.0 — setup does not rewrite them; run:
 * // INFO: infra-kit audit --fix --all
 */
export const checkAgentGuidance = async (): Promise<{ root: string | null; entries: InitEntry[] }> => {
  const { skipped, root, version, written } = await syncRepoGuidance({ dryRun: true })

  if (skipped || root === null) {
    // Silent: `resolveInfraKitRoot` has already printed the reason it declined.
    return {
      root: null,
      entries: [
        {
          step: 'guidance',
          outcome: 'skipped',
          message: 'Agent-instruction files skipped — not an infra-kit repo',
          level: 'silent',
        },
      ],
    }
  }

  return { root, entries: guidanceEntries(version, written) }
}
