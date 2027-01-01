import { describe, expect, it, vi } from 'vitest'

import { createLaunchctl } from 'src/integrations/launchd'
import type { CommandResult } from 'src/lib/run-command'

const answering = (result: Partial<CommandResult>) => {
  const run = vi.fn(async () => {
    return { status: 0, stdout: '', stderr: '', ...result }
  })

  return { run, launchctl: createLaunchctl(run, 501) }
}

/** The real layout: the service's fields sit at one tab, and nested blocks repeat some names. */
const RUNNING =
  'gui/501/x = {\n\tstate = running\n\tpid = 412\n\tlast exit code = (never exited)\n\tspawn = {\n\t\tpid = 1\n\t}\n}\n'

const CRASHING = 'gui/501/x = {\n\tstate = spawn scheduled\n\tlast exit code = 3\n}\n'

describe('createLaunchctl', () => {
  it.each([
    ['a running service', RUNNING, { session: true, loaded: true, pid: 412, lastExit: null }],
    ['a service that keeps exiting', CRASHING, { session: true, loaded: true, pid: null, lastExit: '3' }],
  ])('reads %s', async (_label, stdout, expected) => {
    expect(await answering({ stdout }).launchctl.print('x')).toEqual(expected)
  })

  it('reads exit 113 as "not loaded", and rejects on any other failure', async () => {
    expect(await answering({ status: 113 }).launchctl.print('x')).toEqual({
      session: true,
      loaded: false,
      pid: null,
      lastExit: null,
    })

    await expect(answering({ status: 64, stderr: 'Bad request.\n' }).launchctl.print('x')).rejects.toThrow(
      'launchctl print gui/501/x: Bad request.',
    )
  })

  it('reads exit 112 as "nobody is logged in at the screen"', async () => {
    const { launchctl } = answering({ status: 112, stderr: 'Could not find domain for user gui: 501' })

    expect(await launchctl.print('x')).toEqual({ session: false, loaded: false, pid: null, lastExit: null })
  })

  it('tells a disabled label from an enabled one and from a longer label that ends like it', async () => {
    const stdout = '\tdisabled services = {\n\t\t"x" => enabled\n\t\t"y" => disabled\n\t\t"a.x" => disabled\n\t}\n'
    const { launchctl } = answering({ stdout })

    expect(await launchctl.readDisabled('y')).toBe(true)
    expect(await launchctl.readDisabled('x')).toBe(false)
    expect(await launchctl.readDisabled('z')).toBe(false)
  })

  it('builds the argv of every verb on the user’s own login domain', async () => {
    const { run, launchctl } = answering({})

    await launchctl.enable('x')
    await launchctl.bootstrap('/p.plist')
    await launchctl.kickstart('x')
    await launchctl.bootout('x')

    expect(
      run.mock.calls.map((call) => {
        return (call as unknown[])[1]
      }),
    ).toEqual([
      ['enable', 'gui/501/x'],
      ['bootstrap', 'gui/501', '/p.plist'],
      ['kickstart', '-k', 'gui/501/x'],
      ['bootout', 'gui/501/x'],
    ])
  })

  it('rejects with launchd’s own message when a verb fails', async () => {
    const { launchctl } = answering({ status: 5, stderr: 'Bootstrap failed: 5: Input/output error' })

    await expect(launchctl.bootstrap('/p.plist')).rejects.toThrow('Bootstrap failed: 5: Input/output error')
  })
})
