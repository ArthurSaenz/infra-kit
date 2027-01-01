import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { launchAgentPath } from 'src/integrations/launchd'
import { runCommand } from 'src/lib/run-command'
import type { RunCommand } from 'src/lib/run-command'

import type { DaemonDeps } from '../daemon-deps'
import { daemonFiles } from '../daemon-files'

const LABEL = 'dev.infra-kit.test'

const digest = (content: string): string => {
  return createHash('sha256').update(content).digest('hex')
}

/**
 * What a bundle does when launchd starts it, named by its own text. `busy` finds its port taken. `broken`
 * exits in its self-check and `stalls` never ends it; every other one passes.
 */
export type FakeBundle = `${'good' | 'exits' | 'hangs' | 'busy' | 'broken' | 'stalls'} ${string}`

export interface FakeMachine {
  home: string
  deps: DaemonDeps
  plistPath: string
  /** Every launchctl verb that changes something, in order. */
  changes: string[]
  selfChecks: string[]
  launchd: {
    loaded: boolean
    disabled: boolean
    pid: number
    refusesBootstrap: boolean
    /** False: nobody is logged in at the screen, so the GUI domain does not exist. */
    session: boolean
    /** `bootout` reports "in progress" and lets go of the service only after this many more `print`s. */
    slowBootoutPrints: number
  }
  load: {
    /** Nothing answers before this virtual time, however good the bundle. */
    answersFromMs: number
    /** So many self-checks run into their timeout, whatever the bundle. */
    selfCheckTimeouts: number
  }
  /** What `lsof` prints for the daemon's port. */
  port: { lsof: string }
  /** The bundle the CLI under test ships. */
  ship: (bundle: FakeBundle) => void
  /** Virtual milliseconds since the machine was made. */
  elapsedMs: () => number
  dispose: () => void
}

/**
 * A Mac in a temporary home: real files and a real `openssl`, but launchd, the daemon process and the clock
 * are simulated. The simulated launchd runs the bundle text it finds on disk when it is told to start.
 */
export const fakeMachine = (overrides: Partial<DaemonDeps> = {}): FakeMachine => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ik-machine-'))
  const files = daemonFiles(home)
  const plistPath = launchAgentPath(home, LABEL)
  const bundlePath = path.join(home, 'shipped.js')
  const toolDir = path.join(home, 'tools')
  const changes: string[] = []
  const selfChecks: string[] = []

  const launchd = {
    loaded: false,
    disabled: false,
    pid: 100,
    refusesBootstrap: false,
    session: true,
    slowBootoutPrints: 0,
  }

  const load = { answersFromMs: 0, selfCheckTimeouts: 0 }
  let printsUntilGone = 0
  const port = { lsof: '' }
  let nowMs = 0
  let running = ''

  fs.mkdirSync(toolDir)
  for (const tool of ['infra-kit', 'git', 'pnpm']) fs.writeFileSync(path.join(toolDir, tool), '', { mode: 0o755 })

  const start = (): void => {
    running = fs.readFileSync(files.bundle, 'utf8')
    launchd.pid += 1
  }

  const run: RunCommand = async (command, args, options) => {
    if (command === '/usr/sbin/lsof') return { status: 0, stdout: port.lsof, stderr: '' }
    if (!args.includes('--self-check')) return runCommand(command, args, options)

    const bundle = fs.readFileSync(args[0]!, 'utf8')

    selfChecks.push(bundle)

    if (load.selfCheckTimeouts > 0 || bundle.startsWith('stalls')) {
      load.selfCheckTimeouts -= 1
      nowMs += options.timeoutMs

      return { status: null, stdout: '', stderr: 'no exit after 10s' }
    }

    return bundle.startsWith('broken')
      ? { status: 1, stdout: '', stderr: 'file:///x.mjs:1\n\nError: boom\n    at x\n\nNode.js v24' }
      : { status: 0, stdout: '', stderr: '' }
  }

  const deps: DaemonDeps = {
    platform: 'darwin',
    home,
    label: LABEL,
    port: 1,
    hasGlobalBinary: () => {
      return true
    },
    callerPath: toolDir,
    bundlePath,
    run,
    launchctl: {
      print: async () => {
        if (!launchd.session) return { session: false, loaded: false, pid: null, lastExit: null }

        if (printsUntilGone > 0) {
          printsUntilGone -= 1
          launchd.loaded = printsUntilGone > 0
        }

        const exits = running.startsWith('exits') || running.startsWith('busy')
        const alive = launchd.loaded && !exits
        const lastExit = running.startsWith('busy') ? '75: EX_TEMPFAIL' : '3'

        return {
          session: true,
          loaded: launchd.loaded,
          pid: alive ? launchd.pid : null,
          lastExit: exits ? lastExit : null,
        }
      },
      readDisabled: async () => {
        if (!launchd.session) throw new Error('Could not find domain for user gui: 501')

        return launchd.disabled
      },
      enable: async () => {
        changes.push('enable')
        launchd.disabled = false
      },
      bootstrap: async () => {
        changes.push('bootstrap')
        if (launchd.disabled || launchd.refusesBootstrap) throw new Error('Bootstrap failed: 5: Input/output error')
        launchd.loaded = true
        start()
      },
      kickstart: async () => {
        changes.push('kickstart')
        start()
      },
      bootout: async () => {
        changes.push('bootout')

        if (launchd.slowBootoutPrints > 0) {
          printsUntilGone = launchd.slowBootoutPrints

          throw new Error('Boot-out failed: 36: Operation now in progress')
        }

        launchd.loaded = false
      },
    },
    readHealth: async () => {
      if (!launchd.loaded || !running.startsWith('good') || nowMs < load.answersFromMs)
        throw new Error('connect ECONNREFUSED')

      return { version: running.slice('good '.length), bundle: digest(running), pid: launchd.pid, uptimeSeconds: 1 }
    },
    clock: {
      now: () => {
        return nowMs
      },
      sleep: async (ms) => {
        nowMs += ms
      },
    },
    ...overrides,
  }

  return {
    home,
    deps,
    plistPath,
    changes,
    selfChecks,
    launchd,
    load,
    port,
    ship: (bundle) => {
      fs.writeFileSync(bundlePath, bundle)
    },
    elapsedMs: () => {
      return nowMs
    },
    dispose: () => {
      fs.rmSync(home, { recursive: true, force: true })
    },
  }
}
