import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { daemonFiles } from '../daemon-files'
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

describe('removeDaemon', () => {
  it('leaves no plist, no loaded service and no daemon files (AC 5)', async () => {
    const files = daemonFiles(machine.home)

    expect(await removeDaemon(machine.deps)).toBe('removed')
    expect(fs.existsSync(machine.plistPath)).toBe(false)
    expect(fs.existsSync(files.dir)).toBe(false)
    expect(machine.launchd.loaded).toBe(false)
    expect(fs.existsSync(files.removedMark)).toBe(true)
  })

  it('records the decision on a machine that has no daemon', async () => {
    await removeDaemon(machine.deps)
    fs.rmSync(daemonFiles(machine.home).removedMark)

    expect(await removeDaemon(machine.deps)).toBe('not-installed')
    expect(fs.existsSync(daemonFiles(machine.home).removedMark)).toBe(true)
  })

  it('deletes nothing while launchd still holds the service', async () => {
    const stuck = {
      ...machine.deps,
      launchctl: { ...machine.deps.launchctl, bootout: async () => {} },
    }

    await expect(removeDaemon(stuck)).rejects.toThrow('launchd still holds dev.infra-kit.test')
    expect(fs.existsSync(machine.plistPath)).toBe(true)
    expect(fs.existsSync(daemonFiles(machine.home).bundle)).toBe(true)
  })

  it('touches nothing on another platform', async () => {
    expect(await removeDaemon({ ...machine.deps, platform: 'linux' })).toBe('skipped-platform')
    expect(fs.existsSync(path.join(machine.home, '.infra-kit/daemon-removed'))).toBe(false)
  })
})
