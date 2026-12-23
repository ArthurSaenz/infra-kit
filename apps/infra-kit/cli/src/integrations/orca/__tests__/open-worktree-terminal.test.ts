import { beforeEach, describe, expect, it, vi } from 'vitest'

import { createOrcaOpenPoll, openOrcaWorktreeTerminal } from '../open-worktree-terminal'
import { OrcaError } from '../run-orca'
import { fail, ok, orcaCli, routes } from './orca-cli-mock'

vi.mock('zx', async () => {
  return (await import('./orca-cli-mock')).zxModule
})

const WORKTREE_CWD = '/home/dev/repo-worktrees/release/v1.0.0'

const CREATE_ARGV = [
  'terminal',
  'create',
  '--worktree',
  `path:${WORKTREE_CWD}`,
  '--title',
  '1.0.0',
  '--command',
  'claude',
]

const created = (handle: string) => {
  return ok({ terminal: { handle, tabId: 'tab-1', surface: 'visible' } })
}

const open = (overrides: Partial<Parameters<typeof openOrcaWorktreeTerminal>[0]> = {}) => {
  return openOrcaWorktreeTerminal({
    cwd: WORKTREE_CWD,
    title: '1.0.0',
    focus: true,
    ...overrides,
  })
}

describe('openOrcaWorktreeTerminal', () => {
  beforeEach(() => {
    orcaCli.reset()
  })

  it('opens one focused tab that starts claude, and never splits', async () => {
    orcaCli.respond = routes({ 'terminal create': created('h0') })

    await expect(open()).resolves.toBe('h0')
    expect(orcaCli.calls).toEqual([[...CREATE_ARGV, '--focus']])
  })

  it('never passes --focus when focus is false', async () => {
    orcaCli.respond = routes({ 'terminal create': created('h0') })

    await open({ focus: false })

    expect(orcaCli.calls).toEqual([CREATE_ARGV])
  })

  describe('fresh-worktree poll', () => {
    const notSelectableThenCreated = (refusals: number) => {
      let creates = 0

      return routes({
        'terminal create': () => {
          creates += 1

          return creates <= refusals ? fail('selector_not_found') : created('h0')
        },
      })
    }

    it('resolves on the second try', async () => {
      orcaCli.respond = notSelectableThenCreated(1)

      await expect(open({ poll: createOrcaOpenPoll({ delayMs: 0 }) })).resolves.toBe('h0')

      expect(
        orcaCli.calls.filter(([, verb]) => {
          return verb === 'create'
        }),
      ).toHaveLength(2)
    })

    it('exhausts to orca_worktree_not_selectable after the budget', async () => {
      orcaCli.respond = notSelectableThenCreated(Number.POSITIVE_INFINITY)

      const error = await open({ poll: createOrcaOpenPoll({ attempts: 3, delayMs: 0 }) }).catch((thrown: unknown) => {
        return thrown
      })

      expect(error).toBeInstanceOf(OrcaError)
      expect(error).toMatchObject({ code: 'orca_worktree_not_selectable', data: { cwd: WORKTREE_CWD, attempts: 3 } })
      expect(orcaCli.calls).toHaveLength(3)
    })

    it('circuit-breaks: after one exhaustion the next target of the same batch attempts once', async () => {
      orcaCli.respond = notSelectableThenCreated(Number.POSITIVE_INFINITY)
      const poll = createOrcaOpenPoll({ attempts: 3, delayMs: 0 })

      await expect(open({ poll })).rejects.toMatchObject({ code: 'orca_worktree_not_selectable' })
      expect(poll.exhausted).toBe(true)

      orcaCli.calls = []

      await expect(open({ poll, cwd: '/home/dev/repo-worktrees/other' })).rejects.toMatchObject({
        code: 'orca_worktree_not_selectable',
      })

      expect(orcaCli.calls).toHaveLength(1)
    })

    it('does not retry a non-selector error from create', async () => {
      orcaCli.respond = routes({ 'terminal create': fail('runtime_error', 'Timed out waiting for terminal handle') })

      await expect(open({ poll: createOrcaOpenPoll({ delayMs: 0 }) })).rejects.toMatchObject({ code: 'runtime_error' })
      expect(orcaCli.calls).toHaveLength(1)
    })
  })
})
