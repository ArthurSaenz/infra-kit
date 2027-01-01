import { $ } from 'zx'

import { revParseVerify } from 'src/integrations/git'
import { logger } from 'src/lib/logger'

export const formatLocalDrift = (branch: string, ahead: number, behind: number): string | null => {
  if (ahead === 0) return null

  return `Local '${branch}' has ${ahead} commit(s) not on origin/${branch} (and is ${behind} behind). Delivery uses origin only and leaves local '${branch}' as is.`
}

const readDrift = async (cwd: string, branch: string): Promise<{ ahead: number; behind: number } | null> => {
  if ((await revParseVerify(cwd, `refs/heads/${branch}`)) === null) return null

  const range = `origin/${branch}...${branch}`
  const result = await $({ cwd, quiet: true })`git rev-list --left-right --count ${range}`
  // Left side is `origin/<b>`, so git prints behind first, ahead second.
  const [behind, ahead] = result.stdout.trim().split(/\s+/).map(Number)

  return { ahead: ahead ?? 0, behind: behind ?? 0 }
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
