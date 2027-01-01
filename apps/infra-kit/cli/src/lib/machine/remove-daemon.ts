import fs from 'node:fs'
import { dirname } from 'node:path'

import { launchAgentPath } from 'src/integrations/launchd'

import type { DaemonDeps } from './daemon-deps'
import { daemonFiles } from './daemon-files'
import { withDaemonLock } from './daemon-lock'
import { unloadService } from './daemon-service'

export type RemoveDaemonOutcome = 'removed' | 'not-installed' | 'skipped-platform'

const remove = async (deps: DaemonDeps): Promise<RemoveDaemonOutcome> => {
  const files = daemonFiles(deps.home)
  const plistPath = launchAgentPath(deps.home, deps.label)

  const installed =
    fs.existsSync(plistPath) || fs.existsSync(files.bundle) || (await deps.launchctl.print(deps.label)).loaded

  fs.mkdirSync(dirname(files.removedMark), { recursive: true })
  fs.writeFileSync(files.removedMark, '')

  await unloadService(deps)

  fs.rmSync(plistPath, { force: true })
  fs.rmSync(files.dir, { recursive: true, force: true })

  return installed ? 'removed' : 'not-installed'
}

/**
 * Stop the daemon and delete its plist, program, logs and key. The mark it leaves keeps the next update from
 * installing the daemon again. Without a login session launchd holds no service, so only the files go.
 *
 * Rejects when launchd does not let go of the service, and then deletes nothing.
 */
export const removeDaemon = async (deps: DaemonDeps): Promise<RemoveDaemonOutcome> => {
  if (deps.platform !== 'darwin') return 'skipped-platform'

  return withDaemonLock(deps, () => {
    return remove(deps)
  })
}
