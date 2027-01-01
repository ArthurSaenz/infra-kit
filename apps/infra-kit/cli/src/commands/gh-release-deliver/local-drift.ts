import { readDivergence, revParseVerify } from 'src/integrations/git'
import { logger } from 'src/lib/logger'

export const formatLocalDrift = (branch: string, ahead: number, behind: number): string | null => {
  if (ahead === 0) return null

  return `Local '${branch}' has ${ahead} commit(s) not on origin/${branch} (and is ${behind} behind). Delivery uses origin only and leaves local '${branch}' as is.`
}

const readDrift = async (cwd: string, branch: string): Promise<{ ahead: number; behind: number } | null> => {
  if ((await revParseVerify(cwd, `refs/heads/${branch}`)) === null) return null

  return readDivergence(cwd, branch)
}

/**
 * Warn about local `main`/`dev` commits that origin lacks. Delivery works on origin refs only, so
 * this only tells the operator their checkout differs; it never refuses.
 */
export const reportLocalDrift = async (cwd: string, branches: string[]): Promise<void> => {
  for (const branch of branches) {
    try {
      const drift = await readDrift(cwd, branch)
      const warning = drift && formatLocalDrift(branch, drift.ahead, drift.behind)

      if (warning) logger.warn(warning)
    } catch (error) {
      logger.debug({ err: error }, `Could not compare local ${branch} with origin/${branch}`)
    }
  }
}
