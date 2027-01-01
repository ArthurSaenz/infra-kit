import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { readDaemonState } from '../daemon-state'
import { convergeDaemon } from '../install-daemon'
import { removeDaemon } from '../remove-daemon'
import { fakeMachine } from './fake-machine'
import type { FakeMachine } from './fake-machine'

let machine: FakeMachine

beforeEach(async () => {
  machine = fakeMachine()
  machine.ship('good 1.0.0')
  await convergeDaemon(machine.deps, { unattended: false })
})

afterEach(() => {
  machine.dispose()
})

describe('readDaemonState (AC 4)', () => {
  it('running, also when the CLI that asks is older', async () => {
    const running = { kind: 'running', version: '1.0.0', pid: machine.launchd.pid, provisionalPath: false }

    expect(await readDaemonState(machine.deps, '1.0.0')).toEqual(running)
    expect(await readDaemonState(machine.deps, '0.9.0')).toEqual(running)
  })

  it('running with a provisional PATH after an unattended first install', async () => {
    const fresh = fakeMachine()

    try {
      fresh.ship('good 1.0.0')
      await convergeDaemon(fresh.deps, { unattended: true })

      expect(await readDaemonState(fresh.deps, '1.0.0')).toMatchObject({ kind: 'running', provisionalPath: true })
    } finally {
      fresh.dispose()
    }
  })

  it('outdated, and whether the newer bundle was rolled back', async () => {
    expect(await readDaemonState(machine.deps, '2.0.0')).toEqual({
      kind: 'outdated',
      version: '1.0.0',
      rolledBack: false,
    })

    machine.ship('exits 2.0.0')
    await convergeDaemon(machine.deps, { unattended: true })

    expect(await readDaemonState(machine.deps, '2.0.0')).toMatchObject({ kind: 'outdated', rolledBack: true })
  })

  it('stopped, with the reason', async () => {
    machine.launchd.loaded = false

    expect(await readDaemonState(machine.deps, '1.0.0')).toEqual({
      kind: 'stopped',
      reason: 'launchd has not loaded it',
    })

    machine.port.lsof = 'p77\ncpython3\n'

    expect(await readDaemonState(machine.deps, '1.0.0')).toEqual({
      kind: 'stopped',
      reason: 'python3 (pid 77) holds port 1',
    })
  })

  it('stopped when the process lives but does not answer', async () => {
    const mute = {
      ...machine.deps,
      readHealth: async () => {
        throw new Error('no answer')
      },
    }

    // The daemon's own process on the port is not a squatter.
    machine.port.lsof = `p${machine.launchd.pid}\ncnode\n`

    expect(await readDaemonState(mute, '1.0.0')).toEqual({
      kind: 'stopped',
      reason: `pid ${machine.launchd.pid} does not answer: no answer`,
    })
  })

  it('no verdict from an install that is not global, and none without a login session', async () => {
    const checkout = {
      ...machine.deps,
      hasGlobalBinary: () => {
        return false
      },
    }

    expect(await readDaemonState(checkout, '1.0.0')).toEqual({ kind: 'not-global' })

    machine.launchd.session = false
    machine.launchd.loaded = false
    expect(await readDaemonState(machine.deps, '1.0.0')).toEqual({ kind: 'no-session' })
  })

  it('disabled, removed, not installed and unsupported', async () => {
    machine.launchd.loaded = false
    machine.launchd.disabled = true
    expect(await readDaemonState(machine.deps, '1.0.0')).toEqual({ kind: 'disabled' })

    await removeDaemon(machine.deps)
    expect(await readDaemonState(machine.deps, '1.0.0')).toEqual({ kind: 'removed' })
    expect(await readDaemonState({ ...machine.deps, platform: 'linux' }, '1.0.0')).toEqual({ kind: 'unsupported' })

    const empty = fakeMachine()

    try {
      expect(await readDaemonState(empty.deps, '1.0.0')).toEqual({ kind: 'not-installed' })
    } finally {
      empty.dispose()
    }
  })
})
