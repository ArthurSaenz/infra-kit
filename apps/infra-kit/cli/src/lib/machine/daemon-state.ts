import fs from 'node:fs'

import { launchAgentPath } from 'src/integrations/launchd'
import type { ServiceStatus } from 'src/integrations/launchd'
import { hasNewerVersion } from 'src/lib/semver'

import type { DaemonDeps } from './daemon-deps'
import { daemonFiles } from './daemon-files'
import { hasProvisionalPath } from './install-daemon'

const ANSWER_TIMEOUT_MS = 2_000

const LSOF = '/usr/sbin/lsof'

export type DaemonState =
  | { kind: 'unsupported' | 'not-global' | 'removed' | 'not-installed' | 'disabled' | 'no-session' }
  | { kind: 'running'; version: string; pid: number; provisionalPath: boolean }
  /** `rolledBack`: the newer bundle was tried and did not start. */
  | { kind: 'outdated'; version: string; rolledBack: boolean }
  | { kind: 'stopped'; reason: string }

/** The program that holds the daemon's port, unless it is the daemon. */
const portHolder = async ({ run, port }: DaemonDeps, daemonPid: number | null): Promise<string | null> => {
  const { stdout } = await run(LSOF, ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fpc'], { timeoutMs: 5_000 })
  const pid = stdout.match(/^p(\d+)$/m)?.[1]
  const command = stdout.match(/^c(.+)$/m)?.[1]

  return pid === undefined || Number(pid) === daemonPid ? null : `${command ?? 'a program'} (pid ${pid})`
}

const describeStopped = async (
  deps: DaemonDeps,
  { loaded, pid, lastExit }: ServiceStatus,
  silence: string,
): Promise<DaemonState> => {
  const holder = await portHolder(deps, pid)

  if (holder !== null) return { kind: 'stopped', reason: `${holder} holds port ${deps.port}` }
  if (!loaded) return { kind: 'stopped', reason: 'launchd has not loaded it' }
  if (pid === null) return { kind: 'stopped', reason: `it exits at start (last exit code ${lastExit ?? 'unknown'})` }

  return { kind: 'stopped', reason: `pid ${pid} does not answer: ${silence}` }
}

/** What the machine daemon is doing, judged against the CLI at `cliVersion`. Reads only. */
export const readDaemonState = async (deps: DaemonDeps, cliVersion: string): Promise<DaemonState> => {
  if (deps.platform !== 'darwin') return { kind: 'unsupported' }
  // Setup skips such an install, and its version says nothing about the daemon's.
  if (!deps.hasGlobalBinary()) return { kind: 'not-global' }

  const files = daemonFiles(deps.home)
  const plistPath = launchAgentPath(deps.home, deps.label)

  if (!fs.existsSync(plistPath)) return { kind: fs.existsSync(files.removedMark) ? 'removed' : 'not-installed' }

  try {
    const { version, pid } = await deps.readHealth(ANSWER_TIMEOUT_MS)

    if (hasNewerVersion(cliVersion, version)) {
      return { kind: 'outdated', version, rolledBack: fs.existsSync(files.failedBundle) }
    }

    return { kind: 'running', version, pid, provisionalPath: hasProvisionalPath(fs.readFileSync(plistPath, 'utf8')) }
  } catch (error) {
    const status = await deps.launchctl.print(deps.label)

    if (!status.session) return { kind: 'no-session' }
    if (await deps.launchctl.readDisabled(deps.label)) return { kind: 'disabled' }

    return describeStopped(deps, status, error instanceof Error ? error.message : String(error))
  }
}
