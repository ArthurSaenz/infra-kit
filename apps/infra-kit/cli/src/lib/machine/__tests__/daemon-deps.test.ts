import { homedir } from 'node:os'
import { describe, expect, it } from 'vitest'

import { realDaemonDeps } from 'src/lib/machine'

/** The guard in `vitest.setup.ts`: a test that forgets to inject must not reach this machine's own daemon. */
describe('realDaemonDeps under vitest', () => {
  it('names no real home, installs nothing and contacts nobody', async () => {
    const deps = realDaemonDeps()

    expect(deps.home).not.toBe(homedir())
    expect(deps.hasGlobalBinary()).toBe(false)
    await expect(deps.readHealth(1)).rejects.toThrow('inject')
    await expect(deps.launchctl.print('x')).rejects.toThrow('inject')
  })
})
