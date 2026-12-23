import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { $ } from 'zx'

import { logger } from 'src/lib/logger'

import { listFeatureBranches } from '../feature-branch-refs'

/**
 * Against real git (a bare origin and a clone), not a mocked `$`: the rows come from `for-each-ref`
 * output, and a mocked answer would only prove the parser reads a string the test typed.
 */

vi.mock('src/lib/logger', () => {
  return { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }
})

let tmp: string
let origin: string
let clone: string

const git = (cwd: string, date = '2026-01-01T00:00:00Z') => {
  return $({
    cwd,
    quiet: true,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@t',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@t',
      GIT_AUTHOR_DATE: date,
      GIT_COMMITTER_DATE: date,
    },
  })
}

const commitOn = async (branch: string, date: string): Promise<void> => {
  await git(clone)`git switch -q -c ${branch} main`
  await git(clone, date)`git commit -q --allow-empty -m ${branch}`
  await git(clone)`git switch -q main`
}

beforeEach(async () => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'list-feature-branches-')))
  origin = path.join(tmp, 'origin.git')
  clone = path.join(tmp, 'clone')

  await git(tmp)`git init -q --bare -b main ${origin}`
  await git(tmp)`git clone -q ${origin} ${clone}`
  await git(clone)`git switch -q -c main`
  await git(clone)`git commit -q --allow-empty -m init`
  await git(clone)`git push -q origin main`

  $.cwd = clone
})

afterEach(() => {
  $.cwd = undefined
  fs.rmSync(tmp, { recursive: true, force: true })
})

describe('listFeatureBranches', () => {
  it('merges local and origin refs into one row per branch, local wins', async () => {
    await commitOn('feature/both', '2026-03-01T00:00:00Z')
    await git(clone)`git push -q origin feature/both`
    await commitOn('feature/remote-only', '2026-02-01T00:00:00Z')
    await git(clone)`git push -q origin feature/remote-only`
    await git(clone)`git branch -q -D feature/remote-only`
    await commitOn('feature/local-only', '2026-01-15T00:00:00Z')

    const rows = await listFeatureBranches()

    expect(
      rows.map((row) => {
        return [row.branch, row.location]
      }),
    ).toEqual([
      ['feature/both', 'local'],
      ['feature/remote-only', 'remote'],
      ['feature/local-only', 'local'],
    ])
  })

  it('sorts by commit date desc', async () => {
    await commitOn('feature/old', '2025-01-01T00:00:00Z')
    await commitOn('feature/new', '2026-06-01T00:00:00Z')
    await commitOn('feature/mid', '2025-09-01T00:00:00Z')

    const rows = await listFeatureBranches()

    expect(
      rows.map((row) => {
        return row.branch
      }),
    ).toEqual(['feature/new', 'feature/mid', 'feature/old'])

    expect(rows[0]?.committedAt.toISOString()).toBe('2026-06-01T00:00:00.000Z')
  })

  it('fetches without --prune', async () => {
    await commitOn('feature/gone', '2026-01-02T00:00:00Z')
    await git(clone)`git push -q origin feature/gone`
    await git(clone)`git branch -q -D feature/gone`
    await git(origin)`git branch -q -D feature/gone`

    const rows = await listFeatureBranches()

    expect(rows).toEqual([expect.objectContaining({ branch: 'feature/gone', location: 'remote' })])
  })

  it('falls back to cached refs with a warning when fetch fails', async () => {
    await commitOn('feature/cached', '2026-01-02T00:00:00Z')
    await git(clone)`git push -q origin feature/cached`
    await git(clone)`git branch -q -D feature/cached`
    fs.rmSync(origin, { recursive: true, force: true })

    const rows = await listFeatureBranches()

    expect(rows).toEqual([expect.objectContaining({ branch: 'feature/cached', location: 'remote' })])
    expect(logger.warn).toHaveBeenCalledTimes(1)
  })
})
