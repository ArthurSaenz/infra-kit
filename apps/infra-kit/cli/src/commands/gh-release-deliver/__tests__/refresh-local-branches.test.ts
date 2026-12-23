import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { $ } from 'zx'
import type { LogEntry } from 'zx'

import { logger } from 'src/lib/logger'

import { refreshLocalBranches } from '../refresh-local-branches'

/**
 * Real git against a local bare `origin`: "safe fast-forward" is git's own judgement (ancestry,
 * dirty trees, worktree locks), which a zx mock would answer however the test author believed.
 * `work` is the operator's checkout; `other` is a teammate pushing to the same origin.
 */

vi.mock('src/lib/logger', () => {
  return { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }
})

const savedEnv = { global: process.env.GIT_CONFIG_GLOBAL, nosystem: process.env.GIT_CONFIG_NOSYSTEM }
const originalLog = $.log

let root: string
let origin: string
let work: string
let other: string
let recorded: string[]

const git = async (cwd: string, ...args: string[]): Promise<string> => {
  const result = await $({ cwd, quiet: true })`git ${args}`

  return result.stdout.trim()
}

const commit = async (cwd: string, file: string, content: string): Promise<string> => {
  writeFileSync(path.join(cwd, file), content)
  await git(cwd, 'add', file)
  await git(cwd, 'commit', '-qm', `edit ${file}`)

  return git(cwd, 'rev-parse', 'HEAD')
}

const clone = async (target: string): Promise<void> => {
  await git(root, 'clone', '-q', origin, target)
  await git(target, 'config', 'user.email', 't@t')
  await git(target, 'config', 'user.name', 't')
  await git(target, 'config', 'commit.gpgSign', 'false')
}

/** The teammate moves `branch` on origin, so the operator's local copy falls behind. */
const advanceOrigin = async (branch: string, file: string, content = `${branch}\n`): Promise<string> => {
  await git(other, 'checkout', '-q', branch)
  await git(other, 'pull', '-q', '--ff-only', 'origin', branch)
  const sha = await commit(other, file, content)

  await git(other, 'push', '-q', 'origin', branch)

  return sha
}

const refresh = (branches: string[]): ReturnType<typeof refreshLocalBranches> => {
  recorded = []

  $.log = (entry: LogEntry) => {
    if (entry.kind === 'cmd') recorded.push(entry.cmd)
  }

  return refreshLocalBranches(work, branches).finally(() => {
    $.log = originalLog
  })
}

const head = (cwd: string): Promise<string> => {
  return git(cwd, 'symbolic-ref', '--short', 'HEAD')
}

beforeEach(async () => {
  vi.clearAllMocks()
  // The developer's global config (signing, hooks paths, aliases) must not leak into these repos.
  process.env.GIT_CONFIG_GLOBAL = '/dev/null'
  process.env.GIT_CONFIG_NOSYSTEM = '1'
  root = mkdtempSync(path.join(tmpdir(), 'deliver-refresh-'))
  origin = path.join(root, 'origin.git')
  work = path.join(root, 'work')
  other = path.join(root, 'other')

  await git(root, 'init', '-q', '--bare', '-b', 'main', origin)
  await clone(work)
  await git(work, 'checkout', '-qb', 'main')
  await commit(work, 'a.txt', 'base\n')
  await git(work, 'branch', 'dev')
  await git(work, 'push', '-q', '-u', 'origin', 'main', 'dev')
  await clone(other)
})

afterEach(() => {
  $.log = originalLog
  process.env.GIT_CONFIG_GLOBAL = savedEnv.global
  process.env.GIT_CONFIG_NOSYSTEM = savedEnv.nosystem
  if (savedEnv.global === undefined) delete process.env.GIT_CONFIG_GLOBAL
  if (savedEnv.nosystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM
  rmSync(root, { recursive: true, force: true })
})

describe('refreshLocalBranches — fast-forwards', () => {
  it('updates dev when it is behind and not checked out, leaving HEAD on main', async () => {
    const tip = await advanceOrigin('dev', 'dev.txt')

    await expect(refresh(['dev'])).resolves.toEqual([{ branch: 'dev', result: 'updated' }])

    expect(await git(work, 'rev-parse', 'dev')).toBe(tip)
    expect(await head(work)).toBe('main')
    expect(logger.info).toHaveBeenCalledWith("✓ Local 'dev' updated to origin/dev")
  })

  it('updates the checked-out main and its working tree, HEAD still on main', async () => {
    const tip = await advanceOrigin('main', 'fix.txt', 'hotfix\n')

    await expect(refresh(['main'])).resolves.toEqual([{ branch: 'main', result: 'updated' }])

    expect(await git(work, 'rev-parse', 'HEAD')).toBe(tip)
    expect(readFileSync(path.join(work, 'fix.txt'), 'utf8')).toBe('hotfix\n')
    expect(await head(work)).toBe('main')
  })

  it('reports current, silently, when local already equals origin', async () => {
    await expect(refresh(['main', 'dev'])).resolves.toEqual([
      { branch: 'main', result: 'current' },
      { branch: 'dev', result: 'current' },
    ])

    expect(logger.warn).not.toHaveBeenCalled()
    expect(logger.info).not.toHaveBeenCalled()
  })

  it('never issues git switch, checkout, pull, push or reset', async () => {
    await advanceOrigin('main', 'fix.txt')
    await advanceOrigin('dev', 'dev.txt')

    await expect(refresh(['main', 'dev'])).resolves.toEqual([
      { branch: 'main', result: 'updated' },
      { branch: 'dev', result: 'updated' },
    ])

    expect(recorded.length).toBeGreaterThan(0)

    expect(
      recorded.filter((cmd) => {
        return /^git (?:switch|checkout|pull|push|reset)\b/.test(cmd)
      }),
    ).toEqual([])
  })
})

describe('refreshLocalBranches — leaves the branch as is', () => {
  it('skips local dev 1 ahead / 2 behind (incident topology), pushing nothing', async () => {
    await advanceOrigin('dev', 'dev-1.txt')
    await advanceOrigin('dev', 'dev-2.txt')
    const originDev = await git(origin, 'rev-parse', 'dev')

    await git(work, 'checkout', '-q', 'dev')
    const localDev = await commit(work, 'local.txt', 'unpushed\n')

    await git(work, 'checkout', '-q', 'main')

    const [outcome] = await refresh(['dev'])

    expect(outcome).toMatchObject({ branch: 'dev', result: 'skipped' })
    expect(await git(work, 'rev-parse', 'dev')).toBe(localDev)
    expect(await git(origin, 'rev-parse', 'dev')).toBe(originDev)

    expect(logger.warn).toHaveBeenCalledWith(
      "Local 'dev' was not updated: it has commits that are not on origin/dev. Update it yourself when ready.",
    )
  })

  it('reports a missing local branch as missing, silently', async () => {
    await expect(refresh(['release/v9.9.9'])).resolves.toEqual([{ branch: 'release/v9.9.9', result: 'missing' }])

    expect(logger.warn).not.toHaveBeenCalled()
  })

  it('skips dev checked out in another worktree, naming it, and leaves that worktree alone', async () => {
    const worktree = path.join(root, 'dev-worktree')

    await git(work, 'worktree', 'add', '-q', worktree, 'dev')
    const before = await git(worktree, 'rev-parse', 'HEAD')

    await advanceOrigin('dev', 'dev.txt')

    const [outcome] = await refresh(['dev'])

    expect(outcome).toMatchObject({ branch: 'dev', result: 'skipped' })
    expect(outcome?.reason).toContain('another worktree')
    expect(await git(worktree, 'rev-parse', 'HEAD')).toBe(before)
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("Run 'git pull --ff-only' there"))
  })

  it('skips the checked-out main when an uncommitted change conflicts, keeping the change', async () => {
    const before = await git(work, 'rev-parse', 'HEAD')

    await advanceOrigin('main', 'a.txt', 'from origin\n')
    writeFileSync(path.join(work, 'a.txt'), 'local edit\n')

    const [outcome] = await refresh(['main'])

    expect(outcome).toMatchObject({ branch: 'main', result: 'skipped' })
    expect(await git(work, 'rev-parse', 'HEAD')).toBe(before)
    expect(readFileSync(path.join(work, 'a.txt'), 'utf8')).toBe('local edit\n')

    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.any(Object) }),
      expect.stringContaining("Run 'git pull --ff-only' on 'main'"),
    )
  })

  it('a failing branch does not stop the next one', async () => {
    // A local branch origin never had: its fetch fails, which is the unexpected-error path.
    await git(work, 'branch', 'gone')
    const tip = await advanceOrigin('dev', 'dev.txt')

    const outcomes = await refresh(['gone', 'dev'])

    expect(outcomes).toEqual([
      { branch: 'gone', result: 'skipped', reason: 'unexpected error' },
      { branch: 'dev', result: 'updated' },
    ])

    expect(await git(work, 'rev-parse', 'dev')).toBe(tip)

    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.any(Object) }),
      "Local 'gone' was not updated: an unexpected error occurred.",
    )
  })
})
