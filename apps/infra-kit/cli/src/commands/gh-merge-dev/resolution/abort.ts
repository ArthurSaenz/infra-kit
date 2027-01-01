import { confirmOrExit } from 'src/lib/command-echo'
import { matchesCommandDeclined } from 'src/lib/errors/command-declined-error'
import { logger } from 'src/lib/logger'
import type { MergeDevHold } from 'src/lib/merge-dev-records'

import { discardResolution, idleOutcome } from './record-logic'
import { selectRecords } from './select-records'
import type { ResolutionRunOutcome } from './types'

/** `release merge-dev --abort`: discard the selected resolution worktrees and their state. */
export const abortResolutions = async (args: {
  cwd: string
  versions?: string | string[]
  all?: boolean
  holds: MergeDevHold[]
  confirmedCommand: boolean | undefined
}): Promise<ResolutionRunOutcome> => {
  const { cwd, versions, all, holds, confirmedCommand } = args
  const records = await selectRecords({ cwd, versions, all, holds, allowHeld: true })

  if (records.length === 0) {
    logger.info('ℹ️ No merge-dev resolutions in progress')

    return idleOutcome()
  }

  const plan = {
    branches: records.map((record) => {
      return { branch: record.branch, worktreePath: record.worktreePath }
    }),
  }

  try {
    await confirmOrExit(
      confirmedCommand,
      `Discard the resolution worktrees for: ${records
        .map((record) => {
          return record.branch
        })
        .join(', ')}?`,
      { plan },
    )
  } catch (error) {
    if (!matchesCommandDeclined(error)) throw error

    return { ...idleOutcome(), declined: true }
  }

  for (const record of records) {
    await discardResolution(cwd, record.branch, record.worktreePath)
    logger.info(`🗑️  Discarded the resolution for ${record.branch}`)
  }

  return {
    ...idleOutcome(),
    results: records.map((record) => {
      return { branch: record.branch, status: 'aborted' as const, conflictPaths: record.conflictPaths, pushed: false }
    }),
  }
}
