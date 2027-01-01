import fs from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { logger } from 'src/lib/logger'
import { convergeDaemon } from 'src/lib/machine'
import { fakeMachine } from 'src/lib/machine/__tests__/fake-machine'
import type { FakeMachine } from 'src/lib/machine/__tests__/fake-machine'

import { daemonRemove } from '../daemon-remove'

let machine: FakeMachine
const info = vi.spyOn(logger, 'info').mockImplementation(() => {})

beforeEach(() => {
  info.mockClear()
  machine = fakeMachine()
  machine.ship('good 1.0.0')
})

afterEach(() => {
  machine.dispose()
})

describe('daemon-remove', () => {
  it('removes the daemon and says how to get it back', async () => {
    await convergeDaemon(machine.deps, { unattended: false })

    expect((await daemonRemove(machine.deps)).structuredContent).toEqual({ outcome: 'removed' })
    expect(fs.existsSync(machine.plistPath)).toBe(false)
    expect(info).toHaveBeenCalledWith(expect.stringContaining('run: infra-kit setup'))
  })

  it('says so when there is nothing to remove', async () => {
    expect((await daemonRemove(machine.deps)).structuredContent).toEqual({ outcome: 'not-installed' })

    expect((await daemonRemove({ ...machine.deps, platform: 'linux' })).structuredContent).toEqual({
      outcome: 'skipped-platform',
    })
  })
})
