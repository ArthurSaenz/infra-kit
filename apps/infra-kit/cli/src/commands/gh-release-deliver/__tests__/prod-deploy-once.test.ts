import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { $, cd } from 'zx'

import { fetchPRMergeInfo, listDispatchRuns } from 'src/integrations/gh'
import type { WorkflowRun } from 'src/integrations/gh'
import { OperationError } from 'src/lib/errors/operation-error'
import { logger } from 'src/lib/logger'

import {
  classifyDeployRunEnv,
  classifyRunOutcome,
  dispatchProdDeployOnce,
  findPriorProdDeploy,
} from '../prod-deploy-once'

/**
 * Real git for the ancestry the dedupe rests on; gh is two mocked barrel functions plus a fake `gh`
 * on PATH that records the dispatch, so "zero dispatches" is observed at the process boundary.
 */

vi.mock('src/integrations/gh', async (importOriginal) => {
  return {
    ...(await importOriginal<typeof import('src/integrations/gh')>()),
    fetchPRMergeInfo: vi.fn(),
    listDispatchRuns: vi.fn(),
  }
})

const PR = 77
const MERGED_AT = '2026-12-08T10:00:00Z'
const AFTER = '2026-12-08T10:05:00Z'
const LATER = '2026-12-08T10:10:00Z'
const RESUME = 'infra-kit release deliver --version 1.98.1 --yes'
const DISPATCH = 'workflow run deploy-all.yml --ref main -f environment=prod'
const UNKNOWN_SHA = 'f'.repeat(40)

const originalCwd = process.cwd()
let root: string
let work: string
let ghLog: string
let shas: { before: string; merge: string; after: string }

const commit = async (file: string, content: string): Promise<string> => {
  const message = `edit ${file}`

  writeFileSync(file, content)
  await $`git add ${file} && git commit -qm ${message}`

  return (await $`git rev-parse HEAD`).stdout.trim()
}

const run = (overrides: Partial<WorkflowRun> = {}): WorkflowRun => {
  return {
    databaseId: 501,
    displayTitle: '01 ⚙️ Deploy all [prod]',
    status: 'completed',
    conclusion: 'success',
    headSha: shas.merge,
    createdAt: AFTER,
    url: 'https://github.com/org/repo/actions/runs/501',
    attempt: 1,
    ...overrides,
  }
}

const dispatches = (): string[] => {
  return readFileSync(ghLog, 'utf8').split('\n').filter(Boolean)
}

const deliver = () => {
  return dispatchProdDeployOnce({ cwd: work, landingPrNumber: PR, resumeCommand: RESUME })
}

const failure = async (): Promise<OperationError> => {
  const error = await deliver().catch((e: unknown) => {
    return e
  })

  expect(error).toBeInstanceOf(OperationError)

  return error as OperationError
}

beforeEach(async () => {
  // The developer's global config (signing, hooks paths) must not leak into these repos.
  vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null')
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1')
  $.quiet = true
  root = mkdtempSync(path.join(tmpdir(), 'deliver-prod-once-'))
  work = path.join(root, 'work')
  await $`git init -q --bare ${path.join(root, 'origin.git')}`
  await $`git clone -q ${path.join(root, 'origin.git')} ${work}`
  cd(work)
  await $`git config user.email t@t && git config user.name t && git checkout -qb main`

  const before = await commit('a.txt', 'base\n')
  const merge = await commit('a.txt', 'release\n')
  const after = await commit('b.txt', 'later\n')

  shas = { before, merge, after }
  await $`git push -q origin main`

  const bin = path.join(root, 'bin')

  ghLog = path.join(root, 'gh.log')
  mkdirSync(bin)
  writeFileSync(ghLog, '')
  writeFileSync(path.join(bin, 'gh'), `#!/bin/sh\necho "$*" >> '${ghLog}'\n`)
  chmodSync(path.join(bin, 'gh'), 0o755)
  vi.stubEnv('PATH', `${bin}${path.delimiter}${process.env.PATH}`)

  vi.mocked(fetchPRMergeInfo).mockResolvedValue({ mergedAt: MERGED_AT, mergeCommitOid: merge })
  vi.mocked(listDispatchRuns).mockResolvedValue([])
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  cd(originalCwd)
  rmSync(root, { recursive: true, force: true })
})

describe('classifyDeployRunEnv', () => {
  it('reads [prod] as prod', () => {
    expect(classifyDeployRunEnv('01 ⚙️ Deploy all [prod]')).toBe('prod')
    expect(classifyDeployRunEnv('01 ⚙️ Deploy all [prod] — skip TF')).toBe('prod')
  })

  it('reads another [env] marker as other', () => {
    expect(classifyDeployRunEnv('01 ⚙️ Deploy all [dev]')).toBe('other')
  })

  it('reads a title with no marker as unknown', () => {
    expect(classifyDeployRunEnv('Deploy all')).toBe('unknown')
  })
})

describe('classifyRunOutcome', () => {
  it.each([
    ['queued', '', 'active'],
    ['in_progress', '', 'active'],
    ['completed', 'success', 'succeeded'],
    ['completed', 'failure', 'failed'],
    ['completed', 'cancelled', 'failed'],
    ['completed', 'timed_out', 'failed'],
    ['completed', 'startup_failure', 'failed'],
  ])('%s/%s → %s', (status, conclusion, outcome) => {
    expect(classifyRunOutcome({ status, conclusion })).toBe(outcome)
  })

  it('reads a re-run (attempt 2) in progress as active', () => {
    expect(classifyRunOutcome(run({ status: 'in_progress', conclusion: '', attempt: 2 }))).toBe('active')
  })
})

describe('findPriorProdDeploy', () => {
  const find = (runs: WorkflowRun[]) => {
    return findPriorProdDeploy({
      cwd: work,
      landingPrNumber: PR,
      runs,
      mergedAt: MERGED_AT,
      mergeCommitOid: shas.merge,
    })
  }

  it('does not match a [prod] run on a commit that lacks the merge commit', async () => {
    await expect(find([run({ headSha: shas.before })])).resolves.toBeNull()
  })

  it('matches a [prod] run on a descendant of the merge commit', async () => {
    const descendant = run({ headSha: shas.after })

    await expect(find([descendant])).resolves.toEqual(descendant)
  })

  it('throws on a run whose commit is unknown locally', async () => {
    await expect(find([run({ headSha: UNKNOWN_SHA })])).rejects.toBeInstanceOf(OperationError)
  })
})

describe('dispatchProdDeployOnce — a prior run of this delivery', () => {
  it.each([
    ['queued', ''],
    ['in_progress', ''],
    ['completed', 'success'],
  ])('skips the dispatch for a matched %s/%s run and reports it reused', async (status, conclusion) => {
    vi.mocked(listDispatchRuns).mockResolvedValue([run({ status, conclusion })])

    await expect(deliver()).resolves.toEqual({
      id: 501,
      url: 'https://github.com/org/repo/actions/runs/501',
      reused: true,
      conclusion: conclusion || null,
    })

    expect(dispatches()).toEqual([])
  })

  it('skips the dispatch for an active re-run (attempt 2) of a matched run', async () => {
    vi.mocked(listDispatchRuns).mockResolvedValue([run({ status: 'in_progress', conclusion: '', attempt: 2 })])

    await expect(deliver()).resolves.toMatchObject({ id: 501, reused: true })
    expect(dispatches()).toEqual([])
  })

  it('treats an unmarked run as the prod deploy, with a warning', async () => {
    const warn = vi.spyOn(logger, 'warn')

    vi.mocked(listDispatchRuns).mockResolvedValue([run({ displayTitle: 'Deploy all' })])

    await expect(deliver()).resolves.toMatchObject({ reused: true })

    expect(warn).toHaveBeenCalledWith(
      "⚠ deploy-all run #501 has no [env] marker in its title; treated as this delivery's prod deploy.",
    )

    expect(dispatches()).toEqual([])
  })

  it.each(['failure', 'cancelled', 'timed_out', 'startup_failure'])(
    'refuses a matched run that ended %s, naming gh run rerun, without dispatching',
    async (conclusion) => {
      vi.mocked(listDispatchRuns).mockResolvedValue([run({ conclusion })])

      const error = await failure()

      expect(error.operation).toBe(`deliver: prod deploy run #501 ended ${conclusion}`)

      expect(error.remediation).toBe(
        `re-run it (gh run rerun 501 --failed) or dispatch anew (gh workflow run deploy-all.yml --ref main -f environment=prod), then resume: ${RESUME}`,
      )

      expect(dispatches()).toEqual([])
    },
  )
})

describe('dispatchProdDeployOnce — no prior run', () => {
  it('dispatches exactly once when no run matches', async () => {
    vi.mocked(listDispatchRuns).mockResolvedValue([run({ headSha: shas.before })])

    await expect(deliver()).resolves.toEqual({ id: null, url: null, reused: false, conclusion: null })
    expect(dispatches()).toEqual([DISPATCH])
  })

  it('ignores a [prod] run created before mergedAt, comparing instants rather than strings', async () => {
    // String-greater than MERGED_AT, yet 09:00Z: an earlier instant.
    vi.mocked(listDispatchRuns).mockResolvedValue([run({ createdAt: '2026-12-08T11:00:00+02:00' })])

    await deliver()

    expect(dispatches()).toEqual([DISPATCH])
  })

  it('ignores a [dev] run after mergedAt on a commit containing the merge', async () => {
    vi.mocked(listDispatchRuns).mockResolvedValue([
      run({ displayTitle: '01 ⚙️ Deploy all [dev]', headSha: shas.after }),
    ])

    await deliver()

    expect(dispatches()).toEqual([DISPATCH])
  })
})

describe('dispatchProdDeployOnce — fails closed', () => {
  it('throws without dispatching when listing the runs fails', async () => {
    vi.mocked(listDispatchRuns).mockRejectedValue(
      new OperationError(new Error('HTTP 502'), { operation: 'list deploy-all.yml runs on main' }),
    )

    expect((await failure()).operation).toBe('list deploy-all.yml runs on main')
    expect(dispatches()).toEqual([])
  })

  it.each([
    ['mergeCommitOid', { mergedAt: MERGED_AT, mergeCommitOid: null }],
    ['mergedAt', { mergedAt: null, mergeCommitOid: 'abc' }],
  ])('throws the merge-commit error when %s is null', async (_field, info) => {
    vi.mocked(fetchPRMergeInfo).mockResolvedValue(info)

    const error = await failure()

    expect(error.operation).toBe(`find the merge commit of PR #${PR}`)
    expect(error.remediation).toBe(`check 'gh pr view ${PR} --json mergeCommit,mergedAt'; dispatch was NOT attempted`)
    expect(dispatches()).toEqual([])
  })

  it('throws the merge-commit error, not the generic ancestry one, when the merge commit is missing locally', async () => {
    vi.mocked(fetchPRMergeInfo).mockResolvedValue({ mergedAt: MERGED_AT, mergeCommitOid: UNKNOWN_SHA })
    vi.mocked(listDispatchRuns).mockResolvedValue([run({ headSha: shas.after })])

    expect((await failure()).operation).toBe(`find the merge commit of PR #${PR}`)
    expect(dispatches()).toEqual([])
  })

  it('refuses on an unresolvable newer run even when an older run matches', async () => {
    vi.mocked(listDispatchRuns).mockResolvedValue([
      run({ databaseId: 502, headSha: UNKNOWN_SHA, createdAt: LATER }),
      run({ databaseId: 501, headSha: shas.merge, createdAt: AFTER }),
    ])

    expect((await failure()).operation).toContain('run #502')
    expect(dispatches()).toEqual([])
  })
})
