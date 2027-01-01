import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { setTimeout as sleep } from 'node:timers/promises'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { readLaunchAgentEnvironment } from 'src/integrations/launchd'
import { parseLaunchdProgramArguments } from 'src/integrations/portless/service-file'

import { daemonFiles } from '../daemon-files'
import type { DaemonFiles } from '../daemon-files'
import { convergeDaemon, hasProvisionalPath } from '../install-daemon'
import type { DaemonResult } from '../install-daemon'
import { removeDaemon } from '../remove-daemon'
import { fakeMachine } from './fake-machine'
import type { FakeMachine } from './fake-machine'

let machine: FakeMachine
let files: DaemonFiles

const interactive = (): Promise<DaemonResult> => {
  return convergeDaemon(machine.deps, { unattended: false })
}

const unattended = (): Promise<DaemonResult> => {
  return convergeDaemon(machine.deps, { unattended: true })
}

const plist = (): string => {
  return fs.readFileSync(machine.plistPath, 'utf8')
}

const recordedPath = (): string | undefined => {
  return readLaunchAgentEnvironment(plist()).PATH
}

const runningVersion = async (): Promise<string> => {
  return (await machine.deps.readHealth(1)).version
}

beforeEach(() => {
  machine = fakeMachine()
  files = daemonFiles(machine.home)
  machine.ship('good 1.0.0')
})

afterEach(() => {
  machine.dispose()
})

describe('install', () => {
  it('installs and starts the daemon; a second run changes nothing (AC 1)', async () => {
    expect(await interactive()).toMatchObject({ outcome: 'installed' })
    expect(await runningVersion()).toBe('1.0.0')

    const before = { plist: plist(), pid: machine.launchd.pid, changes: [...machine.changes] }

    expect(await interactive()).toMatchObject({ outcome: 'unchanged' })
    expect({ plist: plist(), pid: machine.launchd.pid, changes: machine.changes }).toEqual(before)
  })

  it('runs the stable node on the copied bundle and hands the daemon no variable but PATH', async () => {
    await interactive()

    expect(parseLaunchdProgramArguments(plist())).toEqual([
      path.join(machine.home, '.infra-kit/node'),
      files.bundle,
      '--port=1',
    ])

    expect(Object.keys(readLaunchAgentEnvironment(plist()))).toEqual(['PATH'])
  })

  it('creates the key before the daemon starts, private to the user', async () => {
    await interactive()

    expect(fs.statSync(files.dir).mode & 0o777).toBe(0o700)
    expect(fs.statSync(path.join(files.dir, 'identity.key')).mode & 0o777).toBe(0o600)
  })

  it('starts a daemon that launchd no longer holds', async () => {
    await interactive()
    machine.changes.length = 0
    machine.launchd.loaded = false

    expect(await unattended()).toMatchObject({ outcome: 'restarted' })
    expect(machine.changes).toEqual(['bootstrap'])
    expect(await runningVersion()).toBe('1.0.0')
  })

  it.each([
    ['another platform', { platform: 'linux' as const }, 'skipped-platform'],
    [
      'an install that is not global',
      {
        hasGlobalBinary: () => {
          return false
        },
      },
      'skipped-local',
    ],
  ])('touches nothing on %s', async (_label, override, outcome) => {
    machine.deps = { ...machine.deps, ...override }

    expect(await interactive()).toMatchObject({ outcome })
    expect(machine.changes).toEqual([])
    expect(fs.existsSync(path.join(machine.home, '.infra-kit'))).toBe(false)
    expect(fs.existsSync(path.join(machine.home, 'Library'))).toBe(false)
  })

  it('reports a launchd refusal, removes what it wrote, and does not blame the bundle', async () => {
    machine.launchd.refusesBootstrap = true

    const result = await interactive()

    expect(result.outcome).toBe('failed')
    expect(result.message).toContain('Bootstrap failed: 5')
    expect(fs.existsSync(machine.plistPath)).toBe(false)
    expect(fs.existsSync(files.failedBundle)).toBe(false)
  })
})

describe('update', () => {
  it('moves the daemon to the new bundle with one restart and keeps the old bundle', async () => {
    await interactive()
    machine.changes.length = 0
    machine.ship('good 2.0.0')

    expect(await unattended()).toMatchObject({ outcome: 'updated' })
    expect(await runningVersion()).toBe('2.0.0')
    expect(machine.changes).toEqual(['kickstart'])
    expect(fs.readFileSync(files.previousBundle, 'utf8')).toBe('good 1.0.0')
  })

  it.each(['exits 2.0.0', 'hangs 2.0.0'] as const)(
    'rolls back a bundle that %s at boot, and the old version answers within 30 s',
    async (bad) => {
      await interactive()

      const startedMs = machine.elapsedMs()

      machine.ship(bad)

      const result = await unattended()

      expect(result.outcome).toBe('failed')
      expect(result.detail).toContain('the previous one runs again')
      expect(await runningVersion()).toBe('1.0.0')
      expect(machine.elapsedMs() - startedMs).toBeLessThan(30_000)
      expect(fs.readFileSync(files.bundle, 'utf8')).toBe('good 1.0.0')
    },
  )

  it('never stops the running daemon for a bundle that fails its self-check', async () => {
    await interactive()
    machine.changes.length = 0
    machine.ship('broken 2.0.0')

    expect(await unattended()).toMatchObject({ outcome: 'failed', detail: 'self-check failed: Error: boom' })
    expect(machine.changes).toEqual([])
    expect(await runningVersion()).toBe('1.0.0')
    expect(fs.existsSync(files.stagedBundle)).toBe(false)
  })

  it('tries a failed bundle once, and says the same line on every later run', async () => {
    await interactive()
    machine.ship('exits 2.0.0')

    const first = await unattended()

    machine.changes.length = 0
    machine.selfChecks.length = 0

    expect(await unattended()).toEqual({ outcome: 'held-back', message: first.message })
    expect(machine.changes).toEqual([])
    expect(machine.selfChecks).toEqual([])
  })

  it('tries again after a failure when the next bundle arrives, and then forgets the failure', async () => {
    await interactive()
    machine.ship('exits 2.0.0')
    await unattended()
    machine.ship('good 3.0.0')

    expect(await unattended()).toMatchObject({ outcome: 'updated' })
    expect(await runningVersion()).toBe('3.0.0')
    expect(fs.existsSync(files.failedBundle)).toBe(false)
  })

  it('tries the same bundle again when the user runs setup', async () => {
    await interactive()
    machine.ship('exits 2.0.0')
    await unattended()
    machine.selfChecks.length = 0

    expect(await interactive()).toMatchObject({ outcome: 'failed' })
    expect(machine.selfChecks).toEqual(['exits 2.0.0'])
  })

  it('leaves no service behind when the first install does not start', async () => {
    machine.ship('exits 1.0.0')

    expect(await interactive()).toMatchObject({ outcome: 'failed' })
    expect(machine.launchd.loaded).toBe(false)
    expect(fs.existsSync(machine.plistPath)).toBe(false)
    expect(fs.existsSync(files.bundle)).toBe(false)
  })

  it('restores the old plist too when launchd refuses the new one', async () => {
    await interactive()

    const before = plist()

    machine.deps = { ...machine.deps, callerPath: '/usr/bin' }
    machine.launchd.refusesBootstrap = true

    expect(await interactive()).toMatchObject({ outcome: 'failed' })
    expect(plist()).toBe(before)
  })
})

describe('pATH', () => {
  const otherDir = (): string => {
    const dir = path.join(machine.home, 'other')

    fs.mkdirSync(dir, { recursive: true })

    return dir
  }

  it('records the worker’s PATH on a first unattended install and marks it provisional', async () => {
    expect(await unattended()).toMatchObject({ outcome: 'installed' })
    expect(recordedPath()).toBe(machine.deps.callerPath)
    expect(hasProvisionalPath(plist())).toBe(true)
  })

  it('installs nothing unattended when the PATH lacks a tool, and names it', async () => {
    fs.rmSync(path.join(machine.deps.callerPath, 'pnpm'))

    const result = await unattended()

    expect(result.outcome).toBe('path-unresolved')
    expect(result.message).toContain('does not find pnpm')
    expect(machine.changes).toEqual([])
    expect(fs.existsSync(machine.plistPath)).toBe(false)
    expect(fs.existsSync(files.dir)).toBe(false)
  })

  it('replaces a provisional PATH when the user runs setup', async () => {
    await unattended()
    machine.deps = { ...machine.deps, callerPath: otherDir() }

    expect(await interactive()).toMatchObject({ outcome: 'restarted' })
    expect(recordedPath()).toBe(otherDir())
    expect(hasProvisionalPath(plist())).toBe(false)
  })

  it('never replaces the user’s PATH unattended, an update included', async () => {
    await interactive()

    const own = recordedPath()

    machine.deps = { ...machine.deps, callerPath: otherDir() }
    machine.ship('good 2.0.0')

    expect(await unattended()).toMatchObject({ outcome: 'updated' })
    expect(recordedPath()).toBe(own)
    expect(hasProvisionalPath(plist())).toBe(false)
  })
})

describe('the user’s own decisions', () => {
  it('stays removed through the next update, until the user runs setup', async () => {
    await interactive()
    await removeDaemon(machine.deps)
    machine.changes.length = 0
    machine.ship('good 2.0.0')

    expect(await unattended()).toMatchObject({ outcome: 'removed' })
    expect(machine.changes).toEqual([])
    expect(fs.existsSync(machine.plistPath)).toBe(false)

    expect(await interactive()).toMatchObject({ outcome: 'installed' })
    expect(fs.existsSync(files.removedMark)).toBe(false)
    expect(await unattended()).toMatchObject({ outcome: 'unchanged' })
  })

  it('leaves a daemon switched off in launchd alone unattended, and switches it on for the user', async () => {
    machine.launchd.disabled = true

    expect(await unattended()).toMatchObject({ outcome: 'disabled' })
    expect(machine.changes).toEqual([])

    expect(await interactive()).toMatchObject({ outcome: 'installed' })
    expect(machine.changes).toEqual(['enable', 'bootstrap'])
  })
})

describe('two runs at once', () => {
  const concurrently = (): void => {
    machine.deps = { ...machine.deps, clock: { now: Date.now, sleep } }
  }

  it('two setups install once, and neither undoes the other', async () => {
    concurrently()

    const results = await Promise.all([interactive(), unattended(), interactive()])

    expect(
      results
        .map((result) => {
          return result.outcome
        })
        .sort(),
    ).toEqual(['installed', 'unchanged', 'unchanged'])

    expect(machine.changes).toEqual(['bootstrap'])
    expect(await runningVersion()).toBe('1.0.0')
  })

  it('an update that waited for a removal sees the removal mark', async () => {
    await interactive()
    concurrently()
    machine.ship('good 2.0.0')

    const [removed, update] = await Promise.all([removeDaemon(machine.deps), unattended()])

    expect(removed).toBe('removed')
    expect(update.outcome).toBe('removed')
    expect(fs.existsSync(machine.plistPath)).toBe(false)
    expect(machine.launchd.loaded).toBe(false)
  })

  it('takes over the lock of a holder that was killed, and gives up on one that lives', async () => {
    const lock = path.join(machine.home, '.infra-kit/daemon.lock')
    const holder = { startedAt: Date.now(), nonce: 'other' }

    fs.mkdirSync(path.dirname(lock))
    // Above the macOS pid range, so no process has it.
    fs.writeFileSync(lock, JSON.stringify({ ...holder, pid: 9_999_999 }))
    expect(await interactive()).toMatchObject({ outcome: 'installed' })
    expect(fs.existsSync(lock)).toBe(false)

    fs.writeFileSync(lock, JSON.stringify({ ...holder, pid: process.pid }))
    machine.changes.length = 0

    expect(await interactive()).toMatchObject({
      outcome: 'failed',
      message: expect.stringContaining('another infra-kit') as unknown as string,
    })

    await expect(removeDaemon(machine.deps)).rejects.toThrow('another infra-kit')
    expect(machine.changes).toEqual([])
  })
})

describe('a bootout that reports an error', () => {
  it('still waits for the service to go, so a rollback brings the old daemon back', async () => {
    await interactive()
    machine.ship('exits 2.0.0')
    machine.launchd.slowBootoutPrints = 3

    expect((await unattended()).detail).toContain('the previous one runs again')
    expect(await runningVersion()).toBe('1.0.0')
  })
})

describe('a setup killed half-way', () => {
  /** Die inside the health wait: nothing after the swap runs, and the lock of a dead process is free. */
  const killAfterSwap = async (bundle: Parameters<FakeMachine['ship']>[0]): Promise<void> => {
    machine.ship(bundle)

    const killed = convergeDaemon(
      {
        ...machine.deps,
        readHealth: async () => {
          if (fs.existsSync(files.bundle) && fs.readFileSync(files.bundle, 'utf8') === bundle)
            await new Promise(() => {})

          return machine.deps.readHealth(1)
        },
      },
      { unattended: true },
    )

    await Promise.race([killed, sleep(300)])
    expect(fs.readFileSync(files.bundle, 'utf8')).toBe(bundle)
    fs.rmSync(path.join(machine.home, '.infra-kit/daemon.lock'), { force: true })
  }

  it('the next run brings the old daemon back and marks the bad bundle', async () => {
    await interactive()
    await killAfterSwap('exits 2.0.0')

    expect(await unattended()).toMatchObject({ outcome: 'failed' })
    expect(await runningVersion()).toBe('1.0.0')
    expect(await unattended()).toMatchObject({ outcome: 'held-back' })
  })

  it('the next run finishes the update of a good bundle', async () => {
    await interactive()
    await killAfterSwap('good 2.0.0')
    await unattended()

    expect(await runningVersion()).toBe('2.0.0')
    expect(await unattended()).toMatchObject({ outcome: 'unchanged' })
  })

  it('an unreadable record of the swap does not stop setup', async () => {
    await interactive()
    fs.writeFileSync(files.pendingSwap, '')

    expect(await unattended()).toMatchObject({ outcome: 'unchanged' })
    expect(fs.existsSync(files.pendingSwap)).toBe(false)
  })

  it('an unreadable record of the swap does not keep a bad bundle in place', async () => {
    await interactive()
    await killAfterSwap('exits 2.0.0')
    fs.writeFileSync(files.pendingSwap, '')

    expect(await unattended()).toMatchObject({ outcome: 'failed' })
    expect(await runningVersion()).toBe('1.0.0')
  })

  it('a killed first install of a bad bundle leaves nothing after the next run', async () => {
    await killAfterSwap('exits 1.0.0')

    expect(await unattended()).toMatchObject({ outcome: 'failed' })
    expect(machine.launchd.loaded).toBe(false)
    expect(fs.existsSync(machine.plistPath)).toBe(false)
  })

  it('brings the old daemon back when the kill came during the rollback of a marked bundle', async () => {
    await interactive()
    machine.ship('exits 2.0.0')
    await unattended()
    fs.writeFileSync(files.previousBundle, 'good 1.0.0')
    await killAfterSwap('exits 3.0.0')
    fs.writeFileSync(files.failedBundle, createHash('sha256').update('exits 3.0.0').digest('hex'))

    expect(await unattended()).toMatchObject({ outcome: 'held-back' })
    expect(await runningVersion()).toBe('1.0.0')
  })
})

describe('a good bundle on a bad moment is not blamed', () => {
  beforeEach(async () => {
    await interactive()
    machine.ship('good 2.0.0')
  })

  const expectRetriedLater = async (): Promise<void> => {
    expect(fs.existsSync(files.failedBundle)).toBe(false)
    machine.load.answersFromMs = 0
    machine.ship('good 2.0.0')
    expect(await unattended()).toMatchObject({ outcome: 'updated' })
    expect(await runningVersion()).toBe('2.0.0')
  }

  it('a self-check that times out while the installed bundle passes is run again', async () => {
    machine.load.selfCheckTimeouts = 1

    expect(await unattended()).toMatchObject({ outcome: 'updated' })
    expect(machine.selfChecks.slice(-3)).toEqual(['good 2.0.0', 'good 1.0.0', 'good 2.0.0'])
  })

  it('a self-check that times out for the installed bundle too is the machine’s fault', async () => {
    machine.changes.length = 0
    machine.load.selfCheckTimeouts = 2

    expect(await unattended()).toMatchObject({ outcome: 'failed' })
    expect(machine.changes).toEqual([])
    await expectRetriedLater()
  })

  it('a machine on which the old daemon does not answer either', async () => {
    machine.load.answersFromMs = machine.elapsedMs() + 60_000

    expect(await unattended()).toMatchObject({ outcome: 'failed' })
    await expectRetriedLater()
  })

  it('a port that another program holds', async () => {
    machine.ship('busy 2.0.0')

    expect((await unattended()).message).toContain('port 1 is taken')
    await expectRetriedLater()
  })

  it('a daemon that answers only just after the deadline', async () => {
    machine.load.answersFromMs = machine.elapsedMs() + 15_000

    const { clock } = machine.deps

    machine.deps = {
      ...machine.deps,
      clock: {
        ...clock,
        sleep: (ms) => {
          return clock.sleep(ms - 1)
        },
      },
    }

    expect(await unattended()).toMatchObject({ outcome: 'updated' })
  })

  it.each(['1', '75: EX_TEMPFAIL'])('a live process beside an old exit code (%s)', async (lastExit) => {
    const { launchctl } = machine.deps

    machine.load.answersFromMs = machine.elapsedMs() + 60_000

    machine.deps = {
      ...machine.deps,
      launchctl: {
        ...launchctl,
        print: async (label) => {
          return { ...(await launchctl.print(label)), lastExit }
        },
      },
    }

    const { message } = await unattended()

    expect(message).toContain('ECONNREFUSED')
    expect(message).not.toContain('is taken')
    await expectRetriedLater()
  })

  it('a machine that is slow during the first wait and recovers during the rollback', async () => {
    machine.changes.length = 0
    machine.load.answersFromMs = machine.elapsedMs() + 14_000

    expect(await unattended()).toMatchObject({ outcome: 'updated' })
    expect(await runningVersion()).toBe('2.0.0')
    expect(fs.existsSync(files.failedBundle)).toBe(false)

    expect(
      machine.changes.filter((change) => {
        return change !== 'bootout'
      }),
    ).toEqual(['kickstart', 'bootstrap', 'bootstrap'])
  })

  it('a Mac that sleeps through the wait', async () => {
    const { clock } = machine.deps
    let sleptOnce = false

    machine.load.answersFromMs = machine.elapsedMs() + 3_600_000 + 5_000

    machine.deps = {
      ...machine.deps,
      clock: {
        ...clock,
        sleep: async (ms) => {
          await clock.sleep(sleptOnce ? ms : 3_600_000)
          sleptOnce = true
        },
      },
    }

    expect(await unattended()).toMatchObject({ outcome: 'updated' })
  })
})

describe('a bundle that hangs is blamed', () => {
  it('in its self-check, when the installed bundle passes its own', async () => {
    await interactive()
    machine.changes.length = 0
    machine.ship('stalls 2.0.0')

    expect(await unattended()).toMatchObject({ outcome: 'failed' })
    expect(machine.changes).toEqual([])
    expect(await unattended()).toMatchObject({ outcome: 'held-back' })
  })
})

describe('nobody logged in at the screen', () => {
  it.each([true, false])('reports a manual step and writes nothing (unattended: %s)', async (isUnattended) => {
    machine.launchd.session = false

    const result = await convergeDaemon(machine.deps, { unattended: isUnattended })

    expect(result.outcome).toBe('no-session')
    expect(fs.existsSync(machine.plistPath)).toBe(false)
    expect(fs.existsSync(files.dir)).toBe(false)
  })

  it('does not stop a removal', async () => {
    await interactive()
    machine.launchd.session = false

    expect(await removeDaemon(machine.deps)).toBe('removed')
    expect(fs.existsSync(machine.plistPath)).toBe(false)
    expect(fs.existsSync(files.dir)).toBe(false)
  })
})

describe('the lock', () => {
  it('stops a run that lost it before the swap, and changes nothing', async () => {
    await interactive()
    machine.changes.length = 0
    machine.ship('good 2.0.0')

    const lock = path.join(machine.home, '.infra-kit/daemon.lock')
    const thief = JSON.stringify({ pid: process.pid, startedAt: Date.now(), nonce: 'thief' })
    const { run } = machine.deps

    machine.deps = {
      ...machine.deps,
      run: async (command, args, options) => {
        if (args.includes('--self-check')) fs.writeFileSync(lock, thief)

        return run(command, args, options)
      },
    }

    expect(await unattended()).toMatchObject({
      outcome: 'failed',
      message: expect.stringContaining('took over') as unknown as string,
    })

    expect(machine.changes).toEqual([])
    expect(fs.readFileSync(files.bundle, 'utf8')).toBe('good 1.0.0')
    expect(fs.existsSync(files.pendingSwap)).toBe(false)
    expect(fs.readFileSync(lock, 'utf8')).toBe(thief)
  })

  it('is held for less than another run waits for it, with every step at its limit', async () => {
    await interactive()

    const { clock, launchctl, readHealth, run } = machine.deps
    let startedMs = 0

    // A killed swap to recover from, a self-check that times out once, and then a bundle that hangs.
    fs.writeFileSync(files.previousBundle, 'good 1.0.0')
    fs.writeFileSync(files.bundle, 'hangs 2.0.0')

    fs.writeFileSync(
      files.pendingSwap,
      JSON.stringify({
        next: createHash('sha256').update('hangs 2.0.0').digest('hex'),
        previous: createHash('sha256').update('good 1.0.0').digest('hex'),
      }),
    )

    await launchctl.kickstart('')
    machine.ship('hangs 2.0.0')
    machine.launchd.slowBootoutPrints = 31

    const timed = (verb: (target: string) => Promise<void>, delayMs: number) => {
      return async (target: string): Promise<void> => {
        await clock.sleep(delayMs)
        startedMs = clock.now()
        await verb(target)
      }
    }

    let checks = 0

    machine.deps = {
      ...machine.deps,
      run: async (command, args, options) => {
        if (!args.includes('--self-check')) return run(command, args, options)

        checks += 1
        await clock.sleep(options.timeoutMs)

        return checks === 1 ? { status: null, stdout: '', stderr: 'no exit' } : run(command, args, options)
      },
      launchctl: {
        ...launchctl,
        bootstrap: timed(launchctl.bootstrap, 0),
        kickstart: timed(launchctl.kickstart, 10_000),
      },
      readHealth: async (timeoutMs) => {
        // The previous daemon answers only to the one request after the deadline.
        if (clock.now() - startedMs < 10_000) {
          await clock.sleep(timeoutMs)

          throw new Error('no answer')
        }

        return readHealth(timeoutMs).catch(async (error: unknown) => {
          await clock.sleep(timeoutMs)

          throw error
        })
      },
    }

    const beganMs = clock.now()

    expect(await unattended()).toMatchObject({
      outcome: 'failed',
      detail: expect.stringContaining('runs again') as unknown as string,
    })

    const heldMs = clock.now() - beganMs

    expect(checks).toBe(3)
    // Near the limit, so that the scenario stays a worst case.
    expect(heldMs).toBeGreaterThan(100_000)
    expect(heldMs).toBeLessThan(140_000)
  })
})
