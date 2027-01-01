import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { daemonDownLine } from '../down-notice'
import type { DownNoticeInput } from '../down-notice'
import { convergeDaemon } from '../install-daemon'
import { fakeMachine } from './fake-machine'
import type { FakeMachine } from './fake-machine'

let machine: FakeMachine

const atTerminal = (over: Partial<DownNoticeInput> = {}): DownNoticeInput => {
  return { argv: ['node', 'cli.js', 'version'], env: {}, stdinIsTTY: true, stderrIsTTY: true, ...over }
}

beforeEach(async () => {
  machine = fakeMachine()
  machine.ship('good 1.0.0')
  await convergeDaemon(machine.deps, { unattended: false })
})

afterEach(() => {
  machine.dispose()
})

describe('daemonDownLine', () => {
  it('names the fix in one line when the daemon is installed but silent', async () => {
    machine.launchd.loaded = false

    const line = await daemonDownLine(atTerminal(), machine.deps)

    expect(line).toContain('does not answer. Run: infra-kit doctor')
    expect(line).not.toContain('\n')
  })

  it('says nothing while the daemon answers', async () => {
    expect(await daemonDownLine(atTerminal(), machine.deps)).toBeNull()
  })

  it.each([
    ['switched off on purpose', { disabled: true }],
    ['without a login session to run in', { session: false }],
  ])('says nothing about a daemon %s', async (_label, state) => {
    Object.assign(machine.launchd, { loaded: false }, state)

    expect(await daemonDownLine(atTerminal(), machine.deps)).toBeNull()
  })

  it('asks nothing on a machine without the daemon', async () => {
    const empty = fakeMachine()
    const readHealth = vi.fn(empty.deps.readHealth)

    try {
      expect(await daemonDownLine(atTerminal(), { ...empty.deps, readHealth })).toBeNull()
      expect(readHealth).not.toHaveBeenCalled()
    } finally {
      empty.dispose()
    }
  })

  it.each([
    ['--json', { argv: ['node', 'cli.js', 'version', '--json'] }],
    ['--agent', { argv: ['node', 'cli.js', 'version', '--agent'] }],
    ['a pipe on stdin', { stdinIsTTY: false }],
    ['a redirected stderr', { stderrIsTTY: false }],
    ['setup', { argv: ['node', 'cli.js', 'setup'] }],
    ['doctor', { argv: ['node', 'cli.js', 'doctor'] }],
    ['daemon-remove', { argv: ['node', 'cli.js', 'daemon-remove'] }],
  ])('stays silent for %s', async (_label, over) => {
    machine.launchd.loaded = false

    expect(await daemonDownLine(atTerminal(over), machine.deps)).toBeNull()
  })
})
