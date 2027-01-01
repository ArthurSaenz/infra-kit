import process from 'node:process'

import { jsonOutput } from 'src/lib/json-output'
import { logger } from 'src/lib/logger'

export interface BranchProgress {
  /** 1-based position of the branch in this step. */
  index: number
  total: number
  branch: string
  outcome: string
  durationMs: number
}

/**
 * @example
 * progressLine({ index: 12, total: 35, branch: 'release/v1.2.3', outcome: 'passed', durationMs: 48_200 })
 * // => '[12/35] release/v1.2.3 passed (48s)'
 */
export const progressLine = ({ index, total, branch, outcome, durationMs }: BranchProgress): string => {
  return `[${index}/${total}] ${branch} ${outcome} (${Math.round(durationMs / 1000)}s)`
}

/** Say that one branch of a step is done, as soon as it is. */
// `--json` mutes the info log, which left an agent's run silent for the whole verify. stderr is free
// there: the payload is the only thing on stdout.
export const reportProgress = (progress: BranchProgress): void => {
  const line = progressLine(progress)

  if (jsonOutput.enabled) {
    process.stderr.write(`${line}\n`)
  } else {
    logger.info(line)
  }
}
