import fs from 'node:fs'
import process from 'node:process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { autoSetup, setup } from 'src/commands/setup'
import type { AutoSetupDeps } from 'src/commands/setup'
import type { AutoSetupRecord } from 'src/lib/auto-setup/record'
import type { ProbeDeps } from 'src/lib/dependency-probe'
import { fakeMachine } from 'src/lib/machine/__tests__/fake-machine'
import type { FakeMachine } from 'src/lib/machine/__tests__/fake-machine'
import { daemonFiles } from 'src/lib/machine/daemon-files'

import { captureStderr, noPortless } from './setup-stderr'

/** The daemon step as `setup` and the background pass run it. Its own rules are in `lib/machine/__tests__`. */

vi.mock('src/commands/setup/init', async (importOriginal) => {
  const actual = await importOriginal<typeof import('src/commands/setup/init')>()

  return { ...actual, initCore: vi.fn() }
})

vi.mock('src/lib/logger', () => {
  return { logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() } }
})

const everyToolPresent: ProbeDeps = {
  runCommand: async () => {
    return { stdout: '1.0.0' }
  },
  resolveBinPath: async (name) => {
    return `/opt/homebrew/bin/${name}`
  },
  realpath: (candidate) => {
    return candidate
  },
  platform: 'darwin',
}

let machine: FakeMachine

const runSetup = async (unattended: boolean) => {
  const { structuredContent } = await setup({
    ...(unattended ? { unattended } : { skipTools: true }),
    probeDeps: everyToolPresent,
    portlessDeps: noPortless(),
    machineDeps: machine.deps,
  })

  return structuredContent
}

/** One background pass: the machine and three projects, each a real unattended `setup` in this process. */
const backgroundPass = async (): Promise<AutoSetupRecord> => {
  let record: AutoSetupRecord | undefined

  const deps: AutoSetupDeps = {
    version: '2.0.0',
    home: machine.home,
    acquireLock: () => {
      return () => {}
    },
    readRecord: () => {
      return null
    },
    writeRecord: (written) => {
      record = written
    },
    discoverProjects: () => {
      return ['/p/one', '/p/two', '/p/three']
    },
    runSetupChild: async () => {
      process.exitCode = undefined

      const payload = await runSetup(true)

      return { status: Number(process.exitCode ?? 0), stdout: JSON.stringify(payload), stderr: '', error: null }
    },
    writeLog: () => {},
  }

  expect(await autoSetup(deps)).toBe('ran')

  return record!
}

beforeEach(() => {
  captureStderr()
  process.exitCode = undefined
  machine = fakeMachine()
  machine.ship('good 1.0.0')
})

afterEach(() => {
  process.exitCode = undefined
  machine.dispose()
})

const machineRow = (payload: Awaited<ReturnType<typeof runSetup>>) => {
  return payload.report.find((section) => {
    return section.label === 'Machine'
  })?.rows
}

describe('the machine daemon step of setup', () => {
  it('installs the daemon and reports one row; the second run reports it unchanged', async () => {
    const first = await runSetup(false)

    expect(first.machineDaemon.outcome).toBe('installed')
    expect(machineRow(first)).toMatchObject([{ name: 'daemon', status: 'changed' }])
    expect(machineRow(await runSetup(false))).toMatchObject([{ name: 'daemon', status: 'ok' }])
    expect(process.exitCode).toBeUndefined()
  })

  it('fails the run, with the reason under the row, when the daemon does not start', async () => {
    machine.ship('exits 1.0.0')

    const payload = await runSetup(false)

    expect(machineRow(payload)).toMatchObject([
      { name: 'daemon', status: 'fail', notes: [expect.stringContaining('it exits at start with code 3')] },
    ])

    expect(process.exitCode).toBe(1)
  })

  it('hands the human the command when a background run cannot use its PATH', async () => {
    machine.deps = { ...machine.deps, callerPath: '/nowhere' }

    const payload = await runSetup(true)

    expect(machineRow(payload)).toMatchObject([{ status: 'manual', notes: ['infra-kit setup'] }])
    expect(process.exitCode).toBeUndefined()
  })
})

describe('a background pass over the machine and three projects', () => {
  it('updates the daemon once (AC 3)', async () => {
    await runSetup(false)
    machine.changes.length = 0
    machine.ship('good 2.0.0')

    const record = await backgroundPass()

    expect(machine.changes).toEqual(['kickstart'])
    expect((await machine.deps.readHealth(1)).version).toBe('2.0.0')

    expect(
      record.runs.map((run) => {
        return run.status
      }),
    ).toEqual(['ok', 'ok', 'ok', 'ok'])
  })

  // One start of the bad bundle, then the reload that brings the old one back. Silence earns a second round.
  const oneRound = ['kickstart', 'bootout', 'bootstrap']
  const secondRound = ['bootout', 'bootstrap', 'bootout', 'bootstrap']

  it.each([
    ['exits 2.0.0', oneRound],
    ['hangs 2.0.0', [...oneRound, ...secondRound]],
  ] as const)(
    'tries a bundle that %s in one run only, and reports it once, on the machine run',
    async (bad, changes) => {
      await runSetup(false)
      machine.selfChecks.length = 0
      machine.changes.length = 0
      machine.ship(bad)

      const record = await backgroundPass()

      expect(machine.selfChecks).toEqual([bad])
      expect(machine.changes).toEqual(changes)
      expect((await machine.deps.readHealth(1)).version).toBe('1.0.0')

      expect(
        record.runs.map((run) => {
          return [run.root, run.status]
        }),
      ).toEqual([
        [null, 'failed'],
        ['/p/one', 'ok'],
        ['/p/two', 'ok'],
        ['/p/three', 'ok'],
      ])
    },
  )

  it('does not bring back a daemon the user removed (AC 5)', async () => {
    fs.mkdirSync(`${machine.home}/.infra-kit`)
    fs.writeFileSync(daemonFiles(machine.home).removedMark, '')

    await backgroundPass()

    expect(machine.changes).toEqual([])
    expect(fs.existsSync(machine.plistPath)).toBe(false)
  })
})
