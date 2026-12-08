import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { $ } from 'zx'

import { logger } from 'src/lib/logger'

import { formatLocalDrift, reportLocalDrift } from '../local-drift'

vi.mock('src/lib/logger', () => {
  return { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }
})

/**
 * Real git: `rev-list --left-right --count` prints its columns in an order a mock would answer
 * however the test author believed, and a swapped column is exactly the bug this must catch.
 */

const savedEnv = { global: process.env.GIT_CONFIG_GLOBAL, nosystem: process.env.GIT_CONFIG_NOSYSTEM }

const EXPECTED_DEV_WARNING =
  "Local 'dev' has 1 commit(s) not on origin/dev (and is 2 behind). Delivery uses origin only and leaves local 'dev' as is."

let root: string
let work: string
let other: string

const git = async (cwd: string, ...args: string[]): Promise<string> => {
  const result = await $({ cwd, quiet: true })`git ${args}`

  return result.stdout.trim()
}

const commit = async (cwd: string, file: string): Promise<void> => {
  writeFileSync(path.join(cwd, file), `${file}\n`)
  await git(cwd, 'add', file)
  await git(cwd, 'commit', '-qm', `edit ${file}`)
}

const clone = async (target: string): Promise<void> => {
  await git(root, 'clone', '-q', path.join(root, 'origin.git'), target)
  await git(target, 'config', 'user.email', 't@t')
  await git(target, 'config', 'user.name', 't')
}

beforeEach(async () => {
  vi.clearAllMocks()
  process.env.GIT_CONFIG_GLOBAL = '/dev/null'
  process.env.GIT_CONFIG_NOSYSTEM = '1'
  root = mkdtempSync(path.join(tmpdir(), 'deliver-drift-'))
  work = path.join(root, 'work')
  other = path.join(root, 'other')

  await git(root, 'init', '-q', '--bare', '-b', 'main', path.join(root, 'origin.git'))
  await clone(work)
  await git(work, 'checkout', '-qb', 'main')
  await commit(work, 'a.txt')
  await git(work, 'branch', 'dev')
  await git(work, 'push', '-q', '-u', 'origin', 'main', 'dev')
  await clone(other)
})

afterEach(() => {
  process.env.GIT_CONFIG_GLOBAL = savedEnv.global
  process.env.GIT_CONFIG_NOSYSTEM = savedEnv.nosystem
  if (savedEnv.global === undefined) delete process.env.GIT_CONFIG_GLOBAL
  if (savedEnv.nosystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM
  rmSync(root, { recursive: true, force: true })
})

describe('formatLocalDrift', () => {
  it('words ahead=1, behind=2 exactly as the plan states', () => {
    expect(formatLocalDrift('dev', 1, 2)).toBe(EXPECTED_DEV_WARNING)
  })

  it('stays silent when the local branch has nothing origin lacks', () => {
    expect(formatLocalDrift('dev', 0, 5)).toBeNull()
  })
})

describe('reportLocalDrift — real git', () => {
  it('warns with ahead and behind read from the right columns: local dev 1 ahead / 2 behind', async () => {
    await git(other, 'checkout', '-q', 'dev')
    await commit(other, 'dev-1.txt')
    await commit(other, 'dev-2.txt')
    await git(other, 'push', '-q', 'origin', 'dev')
    await git(work, 'checkout', '-q', 'dev')
    await commit(work, 'local.txt')
    await git(work, 'fetch', '-q', 'origin')

    await reportLocalDrift(work, ['main', 'dev'])

    expect(vi.mocked(logger.warn).mock.calls).toEqual([[EXPECTED_DEV_WARNING]])
  })

  it('skips a missing local branch and never throws outside a repository', async () => {
    await git(work, 'branch', '-D', 'dev')

    await expect(reportLocalDrift(work, ['main', 'dev'])).resolves.toBeUndefined()
    await expect(reportLocalDrift(root, ['main', 'dev'])).resolves.toBeUndefined()
    expect(logger.warn).not.toHaveBeenCalled()
  })
})
