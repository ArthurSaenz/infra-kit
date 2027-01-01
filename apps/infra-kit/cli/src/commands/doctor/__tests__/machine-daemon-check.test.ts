import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { convergeDaemon, removeDaemon } from 'src/lib/machine'
import { fakeMachine } from 'src/lib/machine/__tests__/fake-machine'
import type { FakeMachine } from 'src/lib/machine/__tests__/fake-machine'

import { checkMachineDaemon } from '../checks/machine'

const SETUP = ['infra-kit setup']

let machine: FakeMachine

beforeEach(async () => {
  machine = fakeMachine()
  machine.ship('good 1.0.0')
  await convergeDaemon(machine.deps, { unattended: false })
})

afterEach(() => {
  machine.dispose()
})

describe('the machine daemon row (AC 4)', () => {
  it('passes while the daemon runs', async () => {
    const row = await checkMachineDaemon('1.0.0', machine.deps)

    expect(row).toMatchObject({ name: 'machine daemon', status: 'pass' })
    expect(row.message).toContain('running infra-kit 1.0.0')
    expect(row.run).toBeUndefined()
  })

  it('fails with the reason and the fix when it is stopped or switched off', async () => {
    machine.launchd.loaded = false

    expect(await checkMachineDaemon('1.0.0', machine.deps)).toEqual({
      name: 'machine daemon',
      status: 'fail',
      message: 'The machine daemon is stopped: launchd has not loaded it',
      run: SETUP,
    })

    machine.launchd.disabled = true

    expect(await checkMachineDaemon('1.0.0', machine.deps)).toMatchObject({
      status: 'fail',
      message: expect.stringContaining('switched off in launchd') as unknown as string,
      run: SETUP,
    })
  })

  it('warns with both versions and the fix when it is outdated, and names a rollback', async () => {
    machine.ship('hangs 2.0.0')
    await convergeDaemon(machine.deps, { unattended: true })

    expect(await checkMachineDaemon('2.0.0', machine.deps)).toEqual({
      name: 'machine daemon',
      status: 'warn',
      message:
        'The machine daemon is outdated: it runs 1.0.0, the CLI is 2.0.0. Version 2.0.0 did not start here and was rolled back',
      run: SETUP,
    })
  })

  it('reports a removal as the user’s choice, not as a failure', async () => {
    await removeDaemon(machine.deps)

    const row = await checkMachineDaemon('1.0.0', machine.deps)

    expect(row.status).toBe('skip')
    expect(row.message).toContain('removed by you')
  })

  it('skips for an install that setup would skip, and names no fix that does nothing', async () => {
    const row = await checkMachineDaemon('1.0.0', {
      ...machine.deps,
      hasGlobalBinary: () => {
        return false
      },
    })

    expect(row.status).toBe('skip')
    expect(row.run).toBeUndefined()
  })

  it('skips on another platform, and turns an unreadable state into a row', async () => {
    expect(await checkMachineDaemon('1.0.0', { ...machine.deps, platform: 'linux' })).toMatchObject({
      status: 'skip',
      message: 'the machine daemon runs on macOS only',
    })

    machine.launchd.loaded = false

    const broken = {
      ...machine.deps,
      launchctl: {
        ...machine.deps.launchctl,
        print: async () => {
          throw new Error('launchctl print: no')
        },
      },
    }

    expect(await checkMachineDaemon('1.0.0', broken)).toMatchObject({ status: 'fail', run: SETUP })
  })
})
