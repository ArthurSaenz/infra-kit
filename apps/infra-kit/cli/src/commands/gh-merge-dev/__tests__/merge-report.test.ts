import { afterEach, describe, expect, it, vi } from 'vitest'

import { commandEcho } from 'src/lib/command-echo'
import { logger } from 'src/lib/logger'

import { report, toResultEntries } from '../merge-report'
import type { RunOutcome } from '../merge-result'

const BRANCH = 'release/v1.2.3'

const outcome = (overrides: Partial<RunOutcome>): RunOutcome => {
  return {
    entries: [{ branch: BRANCH, status: 'merged', mergeSha: 'abc' } as RunOutcome['entries'][number]],
    selected: [BRANCH],
    pushed: false,
    pushAborted: false,
    declined: false,
    ...overrides,
  }
}

/**
 * The order in which the causes outrank each other. A run reaches most of these pairs only by a race
 * (a teammate's merge during verification, say), so the handler tests cannot pin all of them.
 */
describe('toResultEntries — status precedence', () => {
  it.each<{ name: string; given: Partial<RunOutcome>; status: string; pushed: boolean }>([
    { name: 'the plan status when nothing overrides it', given: {}, status: 'merged', pushed: false },
    { name: 'the plan status when the push landed', given: { pushed: true }, status: 'merged', pushed: true },
    {
      name: 'push-aborted over the plan status of a branch that was in the push',
      given: { pushAborted: true },
      status: 'push-aborted',
      pushed: false,
    },
    {
      name: 'up-to-date over push-aborted, for a branch dropped before the push',
      given: { pushAborted: true, droppedUpToDate: [BRANCH] },
      status: 'up-to-date',
      pushed: false,
    },
    {
      name: 'origin-moved over push-aborted, for a branch that left the push',
      given: { pushAborted: true, originMoved: new Map([[BRANCH, { reason: 'moved', deleted: false }]]) },
      status: 'origin-moved',
      pushed: false,
    },
    {
      name: 'verify-failed over up-to-date and push-aborted',
      given: { pushAborted: true, droppedUpToDate: [BRANCH], verifyFailed: new Map([[BRANCH, 'install failed']]) },
      status: 'verify-failed',
      pushed: false,
    },
    {
      name: 'verify-failed by membership, even with an empty reason',
      given: { pushed: true, verifyFailed: new Map([[BRANCH, '']]) },
      status: 'verify-failed',
      pushed: false,
    },
  ])('reports $name', ({ given, status, pushed }) => {
    expect(toResultEntries(outcome(given))).toEqual([expect.objectContaining({ branch: BRANCH, status, pushed })])
  })

  it('keeps the plan status of a branch the aborted push never carried', () => {
    const conflict = { branch: BRANCH, status: 'conflict' } as RunOutcome['entries'][number]

    expect(toResultEntries(outcome({ entries: [conflict], pushAborted: true }))[0]?.status).toBe('conflict')
  })

  it('trusts what origin carries over the push verdict', () => {
    const [entry] = toResultEntries(outcome({ pushAborted: true, landedBranches: [BRANCH] }))

    expect(entry).toMatchObject({ status: 'push-aborted', pushed: true })
  })

  it('leaves out a branch that was planned but not selected', () => {
    expect(toResultEntries(outcome({ selected: [] }))).toEqual([])
  })
})

describe('report — what is printed, in order', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('logs each branch, then the summary, then the command echo', () => {
    const printed: string[] = []

    vi.spyOn(logger, 'info').mockImplementation((line: unknown) => {
      printed.push(typeof line === 'string' ? 'summary' : 'branch')
    })

    vi.spyOn(commandEcho, 'print').mockImplementation(() => {
      printed.push('echo')
    })

    report({ ...outcome({ pushed: true }), dryRun: false, worktrees: [], skipped: [], integrationRef: 'origin/dev' })

    expect(printed).toEqual(['branch', 'summary', 'echo'])
  })
})
