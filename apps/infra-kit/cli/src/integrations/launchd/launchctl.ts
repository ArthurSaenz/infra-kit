import process from 'node:process'

import { runCommand } from 'src/lib/run-command'
import type { CommandResult, RunCommand } from 'src/lib/run-command'

const LAUNCHCTL_TIMEOUT_MS = 20_000

/** `launchctl print` exits with this for a label the domain does not hold. */
const NO_SUCH_SERVICE = 113

/** And with this when the whole GUI domain is missing: the user is not logged in at the screen, as over SSH. */
const NO_SUCH_DOMAIN = 112

export interface ServiceStatus {
  /** Whether the user has a GUI login session, the only place these services can run. */
  session: boolean
  loaded: boolean
  /** The running process, or null while launchd has none. */
  pid: number | null
  /** How the last process ended, in launchd's own words; null before the first exit. */
  lastExit: string | null
}

/** The verbs infra-kit uses on one user's GUI login domain. Every one rejects with launchd's own message. */
export interface Launchctl {
  print: (label: string) => Promise<ServiceStatus>
  /** Whether the user switched the label off; launchd then refuses to load it. */
  readDisabled: (label: string) => Promise<boolean>
  enable: (label: string) => Promise<void>
  bootstrap: (plistPath: string) => Promise<void>
  /** Restart a loaded service, killing its running process first. */
  kickstart: (label: string) => Promise<void>
  bootout: (label: string) => Promise<void>
}

const parsePrint = (stdout: string): ServiceStatus => {
  // One tab: the service's own fields. Deeper blocks repeat some of these names.
  const field = (name: string): string | null => {
    return stdout.match(new RegExp(`^\\t${name} = (.+)$`, 'm'))?.[1] ?? null
  }

  const pid = Number(field('pid') ?? Number.NaN)
  const lastExit = field('last exit code')

  return {
    session: true,
    loaded: true,
    pid: Number.isInteger(pid) ? pid : null,
    lastExit: lastExit === '(never exited)' ? null : lastExit,
  }
}

/**
 * @example
 * await createLaunchctl().print('dev.infra-kit.daemon') // => { session: true, loaded: true, pid: 412, lastExit: null }
 */
export const createLaunchctl = (run: RunCommand = runCommand, uid: number = process.getuid?.() ?? 0): Launchctl => {
  const domain = `gui/${uid}`

  const fail = (args: readonly string[], result: CommandResult): never => {
    const reason = result.stderr.trim() || result.stdout.trim() || `exit ${String(result.status)}`

    throw new Error(`launchctl ${args.join(' ')}: ${reason}`)
  }

  const attempt = (args: readonly string[]): Promise<CommandResult> => {
    return run('launchctl', args, { timeoutMs: LAUNCHCTL_TIMEOUT_MS })
  }

  const launchctl = async (...args: readonly string[]): Promise<string> => {
    const result = await attempt(args)

    return result.status === 0 ? result.stdout : fail(args, result)
  }

  return {
    print: async (label) => {
      const args = ['print', `${domain}/${label}`]
      const result = await attempt(args)

      if (result.status === NO_SUCH_SERVICE || result.status === NO_SUCH_DOMAIN) {
        return { session: result.status === NO_SUCH_SERVICE, loaded: false, pid: null, lastExit: null }
      }

      return result.status === 0 ? parsePrint(result.stdout) : fail(args, result)
    },
    readDisabled: async (label) => {
      return (await launchctl('print-disabled', domain)).split('\n').some((line) => {
        return line.trim() === `"${label}" => disabled`
      })
    },
    enable: async (label) => {
      await launchctl('enable', `${domain}/${label}`)
    },
    bootstrap: async (plistPath) => {
      await launchctl('bootstrap', domain, plistPath)
    },
    kickstart: async (label) => {
      await launchctl('kickstart', '-k', `${domain}/${label}`)
    },
    bootout: async (label) => {
      await launchctl('bootout', `${domain}/${label}`)
    },
  }
}
