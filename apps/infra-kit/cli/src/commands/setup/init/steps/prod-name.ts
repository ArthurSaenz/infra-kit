import { trackedWrites } from 'src/lib/tracked-writes'

import { withheldWriteEntry } from '../init-report'
import type { InitEntry } from '../init-report'
import { renameProdInRepoCommands, renameProdInTokenStores } from '../rename-prod-observability'

/**
 * Retire `prod_observability` as an environment name: in the token stores always, and in the repo's own
 * `env-load` commands when tracked files may be written.
 */
export const renameProdObservability = async (root: string | null): Promise<InitEntry[]> => {
  const entries: InitEntry[] = []
  const projects = renameProdInTokenStores()

  if (projects.length > 0) {
    entries.push({
      step: 'prod-name',
      outcome: 'written',
      message: `Renamed the "prod_observability" token to "prod" for: ${projects.join(', ')}`,
      level: 'info',
    })
  }

  const files = root === null ? [] : await renameProdInRepoCommands(root, { write: !trackedWrites.withheld })

  if (root !== null && files.length > 0) {
    entries.push(
      trackedWrites.withheld
        ? withheldWriteEntry('prod-name', root, files.join(', '), ['`env-load -c prod` in place of the retired name'])
        : {
            step: 'prod-name',
            outcome: 'written',
            message: `Renamed the environment to "prod" in \`env-load\` commands — commit: ${files.join(', ')}`,
            level: 'info',
          },
    )
  }

  if (entries.length > 0) return entries

  return [{ step: 'prod-name', outcome: 'unchanged', message: 'Production is named "prod" everywhere', level: 'debug' }]
}
