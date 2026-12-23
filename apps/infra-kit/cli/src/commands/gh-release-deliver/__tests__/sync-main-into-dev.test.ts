import { execFileSync } from 'node:child_process'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { $ } from 'zx'
import type { LogEntry } from 'zx'

import { OperationError } from 'src/lib/errors/operation-error'

import { syncMainIntoDev } from '../sync-main-into-dev'

/**
 * Real git against a local bare `origin`: the sync is ref arithmetic (ancestry, merge parents,
 * non-forced push rejections), which a zx mock would answer however the test author believed.
 * `work` is the operator's checkout; `other` is a teammate pushing to the same origin.
 */

// Absolute, not `git` off PATH (sonarjs/no-os-command-from-path); same choice as the git-flow fixture.
const GIT_BIN = '/usr/bin/git'
const RESUME = 'infra-kit release deliver --version 1.98.1 --yes'
const savedEnv = { global: process.env.GIT_CONFIG_GLOBAL, nosystem: process.env.GIT_CONFIG_NOSYSTEM }
const originalLog = $.log

let root: string
let origin: string
let work: string
let other: string
let recorded: string[]
let onCommandEnd: ((cmd: string) => void) | undefined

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

const originSha = (ref: string): Promise<string> => {
  return git(origin, 'rev-parse', ref)
}

const clone = async (target: string): Promise<void> => {
  await git(root, 'clone', '-q', origin, target)
  await git(target, 'config', 'user.email', 't@t')
  await git(target, 'config', 'user.name', 't')
  await git(target, 'config', 'commit.gpgSign', 'false')
}

/** Every zx command the sync issues, in order; `onCommandEnd` fires synchronously before the sync resumes. */
const sync = (): Promise<unknown> => {
  const commands = new Map<string, string>()

  recorded = []

  $.log = (entry: LogEntry) => {
    if (entry.kind === 'cmd') {
      recorded.push(entry.cmd)
      commands.set(entry.id, entry.cmd)
    }

    if (entry.kind === 'end') onCommandEnd?.(commands.get(entry.id) ?? '')
  }

  return syncMainIntoDev({ cwd: work, resumeCommand: RESUME })
    .catch((error: unknown) => {
      return error
    })
    .finally(() => {
      $.log = originalLog
    })
}

const pushes = (): string[] => {
  return recorded.filter((cmd) => {
    return cmd.startsWith('git push')
  })
}

beforeEach(async () => {
  // The developer's global config (signing, hooks paths, aliases) must not leak into these repos.
  process.env.GIT_CONFIG_GLOBAL = '/dev/null'
  process.env.GIT_CONFIG_NOSYSTEM = '1'
  onCommandEnd = undefined
  root = mkdtempSync(path.join(tmpdir(), 'deliver-sync-'))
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

/** origin/main and origin/dev each move on their own, so the sync needs a real merge commit. */
const divergeOrigin = async (): Promise<{ devSha: string; mainSha: string }> => {
  await git(other, 'checkout', '-q', 'dev')
  await commit(other, 'dev-1.txt', 'dev 1\n')
  await commit(other, 'dev-2.txt', 'dev 2\n')
  await git(other, 'checkout', '-q', 'main')
  await commit(other, 'fix.txt', 'hotfix\n')
  await git(other, 'push', '-q', 'origin', 'main', 'dev')

  return { devSha: await originSha('dev'), mainSha: await originSha('main') }
}

describe('syncMainIntoDev — incident topology', () => {
  it.each(['dev', 'release/v1.98.1'])(
    'merges on origin refs with local dev 1 ahead / 2 behind, HEAD on %s, leaving the checkout untouched',
    async (headBranch) => {
      const before = await divergeOrigin()

      await git(work, 'checkout', '-q', 'dev')
      await commit(work, 'local.txt', 'unpushed\n')
      if (headBranch !== 'dev') await git(work, 'checkout', '-qb', headBranch)
      writeFileSync(path.join(work, 'scratch.txt'), 'untracked\n')

      const localBefore = await git(work, 'rev-parse', 'dev', 'HEAD')
      const statusBefore = await git(work, 'status', '--porcelain')

      expect(await git(work, 'rev-list', '--left-right', '--count', 'dev...origin/dev')).toBe('1\t0')

      await git(work, 'fetch', '-q', 'origin')
      expect(await git(work, 'rev-list', '--left-right', '--count', 'dev...origin/dev')).toBe('1\t2')

      await expect(sync()).resolves.toBe('merged')

      expect(await git(origin, 'rev-list', '--parents', '-n', '1', 'dev')).toBe(
        `${await originSha('dev')} ${before.devSha} ${before.mainSha}`,
      )

      expect(await git(work, 'rev-parse', 'dev', 'HEAD')).toBe(localBefore)
      expect(await git(work, 'status', '--porcelain')).toBe(statusBefore)
    },
  )

  it('never issues git switch or git pull', async () => {
    await divergeOrigin()

    await expect(sync()).resolves.toBe('merged')

    expect(recorded.length).toBeGreaterThan(0)

    expect(
      recorded.filter((cmd) => {
        return /^git (?:switch|pull)\b/.test(cmd)
      }),
    ).toEqual([])
  })
})

describe('syncMainIntoDev — outcomes', () => {
  it('fast-forwards origin/dev to origin/main when dev has nothing of its own', async () => {
    await git(other, 'checkout', '-q', 'main')
    await commit(other, 'fix.txt', 'hotfix\n')
    await git(other, 'push', '-q', 'origin', 'main')

    await expect(sync()).resolves.toBe('fast-forward')

    expect(await originSha('dev')).toBe(await originSha('main'))
  })

  it('reports up-to-date and pushes nothing when origin/dev already contains origin/main', async () => {
    await git(other, 'checkout', '-q', 'dev')
    await commit(other, 'dev-1.txt', 'dev 1\n')
    await git(other, 'push', '-q', 'origin', 'dev')
    const devBefore = await originSha('dev')

    await expect(sync()).resolves.toBe('up-to-date')

    expect(await originSha('dev')).toBe(devBefore)
    expect(pushes()).toEqual([])
  })

  it('refuses a conflicting merge, naming the path, and leaves origin/dev alone', async () => {
    await git(other, 'checkout', '-q', 'dev')
    await commit(other, 'a.txt', 'dev\n')
    await git(other, 'checkout', '-q', 'main')
    await commit(other, 'a.txt', 'main\n')
    await git(other, 'push', '-q', 'origin', 'main', 'dev')
    const devBefore = await originSha('dev')

    const error = await sync()

    expect(error).toBeInstanceOf(OperationError)
    expect((error as OperationError).message).toContain('would conflict')
    expect((error as OperationError).message).toContain('a.txt')
    expect((error as OperationError).message).toContain(`then resume: ${RESUME}`)
    expect(await originSha('dev')).toBe(devBefore)
    expect(pushes()).toEqual([])
  })
})

describe('syncMainIntoDev — rejected push', () => {
  it('retries once when origin/dev moved between fetch and push, never forcing', async () => {
    await divergeOrigin()
    await git(other, 'checkout', '-q', 'dev')
    await git(other, 'pull', '-q', '--ff-only', 'origin', 'dev')
    const racer = await commit(other, 'race.txt', 'teammate\n')
    let raced = false

    onCommandEnd = (cmd) => {
      if (raced || !cmd.startsWith('git commit-tree')) return
      raced = true
      execFileSync(GIT_BIN, ['-C', other, 'push', '-q', 'origin', 'dev'])
    }

    await expect(sync()).resolves.toBe('merged')

    const devTip = await originSha('dev')

    expect(pushes()).toHaveLength(2)
    for (const cmd of pushes()) {
      expect(cmd).not.toMatch(/--force|\s\+/)
    }
    await expect(git(origin, 'merge-base', '--is-ancestor', racer, devTip)).resolves.toBe('')
    await expect(git(origin, 'merge-base', '--is-ancestor', await originSha('main'), devTip)).resolves.toBe('')
  })

  it('throws the push-rights error after ONE attempt when origin/dev did not move', async () => {
    await divergeOrigin()
    const devBefore = await originSha('dev')
    const hook = path.join(origin, 'hooks', 'pre-receive')

    writeFileSync(hook, '#!/bin/sh\necho "denied by policy" >&2\nexit 1\n')
    chmodSync(hook, 0o755)

    const error = await sync()

    expect(error).toBeInstanceOf(OperationError)
    expect((error as OperationError).message).toContain('sync main into dev: push ')
    expect((error as OperationError).message).toContain('check push rights and protection on dev')
    expect((error as OperationError).message).not.toContain('moved during the sync twice')
    expect(pushes()).toHaveLength(1)
    expect(await originSha('dev')).toBe(devBefore)
  })
})

describe('syncMainIntoDev — signing', () => {
  it('passes -S when commit.gpgSign is true: a failing gpg program stops the sync, nothing pushed', async () => {
    await divergeOrigin()
    const devBefore = await originSha('dev')

    await git(work, 'config', 'commit.gpgSign', 'true')
    await git(work, 'config', 'gpg.program', '/usr/bin/false')

    const error = await sync()

    expect(error).toBeInstanceOf(OperationError)
    expect((error as OperationError).message).toContain('sign the merge commit (commit.gpgSign is true)')
    expect(pushes()).toEqual([])
    expect(await originSha('dev')).toBe(devBefore)
  })

  it('writes an unsigned merge when commit.gpgSign is unset', async () => {
    await divergeOrigin()

    await git(work, 'config', '--unset', 'commit.gpgSign')
    await git(work, 'config', 'gpg.program', '/usr/bin/false')

    await expect(sync()).resolves.toBe('merged')

    expect(await git(origin, 'cat-file', '-p', 'dev')).not.toContain('gpgsig')
  })
})
