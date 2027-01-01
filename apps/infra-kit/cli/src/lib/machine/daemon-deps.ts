import fs from 'node:fs'
import { homedir } from 'node:os'
import process from 'node:process'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

import { createLaunchctl } from 'src/integrations/launchd'
import type { Launchctl } from 'src/integrations/launchd'
import { realPortlessStableDeps } from 'src/integrations/portless'
import { runCommand } from 'src/lib/run-command'
import type { RunCommand } from 'src/lib/run-command'

import { DAEMON_LABEL, DAEMON_PORT, daemonFiles } from './daemon-files'
import { requestHealth } from './health'
import type { DaemonHealth } from './health'
import { readIdentity } from './identity'

export interface DaemonClock {
  now: () => number
  sleep: (ms: number) => Promise<unknown>
}

/** Everything the daemon's installer, remover and status reader touch outside `home`. */
export interface DaemonDeps {
  platform: NodeJS.Platform
  home: string
  label: string
  port: number
  /** The same gate the portless link uses: a checkout never installs itself as the machine's service. */
  hasGlobalBinary: () => boolean
  /** The PATH of the process that runs setup. */
  callerPath: string
  /** The daemon bundle this CLI ships. */
  bundlePath: string
  launchctl: Launchctl
  run: RunCommand
  /** One health request; rejects with the reason when the daemon does not answer. */
  readHealth: (timeoutMs: number) => Promise<DaemonHealth>
  clock: DaemonClock
}

/** `overrides` is how a test, or a run against a scratch home, moves the service off this machine's own. */
export const realDaemonDeps = (overrides: Partial<DaemonDeps> = {}): DaemonDeps => {
  const home = overrides.home ?? homedir()
  const port = overrides.port ?? DAEMON_PORT

  return {
    platform: process.platform,
    home,
    label: DAEMON_LABEL,
    port,
    hasGlobalBinary: realPortlessStableDeps().node.hasGlobalBinary,
    callerPath: process.env.PATH ?? '',
    // Emitted beside this module's own bundle.
    bundlePath: fileURLToPath(new URL('./daemon.js', import.meta.url)),
    launchctl: createLaunchctl(),
    run: runCommand,
    readHealth: async (timeoutMs) => {
      const { dir } = daemonFiles(home)
      const identity = fs.existsSync(dir) ? readIdentity(dir) : null

      if (identity === null) throw new Error('this machine has no daemon certificate')

      return requestHealth({ identity, port, timeoutMs })
    },
    clock: { now: Date.now, sleep },
    ...overrides,
  }
}
