import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { readUpstream } from 'src/integrations/git'
import type { FakeCommandResult } from 'src/integrations/git/__tests__/zx-command-mock'

import { classifyFeatureBranches } from '../feature-branch-refs'

/**
 * Local / remote / missing per branch. A local branch is answered from refs alone, so `worktrees add`
 * can open it offline.
 */

const realZx = vi.hoisted(() => {
  return { enabled: false }
})

const shellCommands = vi.hoisted(() => {
  return [] as string[]
})

const exitCodes = vi.hoisted(() => {
  return new Map<string, number>()
})

// The mock answers the classify cases; the readUpstream case runs real git (`realZx.enabled`), because
// "configured but gone" is git's behaviour, not a string this test could type.
vi.mock('zx', async (importOriginal) => {
  const actual = await importOriginal<typeof import('zx')>()
  const { zxCommandMock } = await import('src/integrations/git/__tests__/zx-command-mock')

  const fake = zxCommandMock((command): FakeCommandResult => {
    shellCommands.push(command)

    return { exitCode: exitCodes.get(command) ?? 0 }
  })

  const $ = new Proxy(actual.$, {
    apply: (target, thisArg, args: unknown[]) => {
      return Reflect.apply(realZx.enabled ? target : fake, thisArg, args)
    },
  })

  return { ...actual, $ }
})

const missingLocally = (branch: string): void => {
  exitCodes.set(`git show-ref --verify --quiet refs/heads/${branch}`, 1)
}

const missingOnOrigin = (branch: string): void => {
  exitCodes.set(`git fetch origin ${branch}`, 1)
}

beforeEach(() => {
  shellCommands.length = 0
  exitCodes.clear()
  realZx.enabled = false
})

describe('classifyFeatureBranches', () => {
  it('classifies a local branch with no network call', async () => {
    const result = await classifyFeatureBranches(['feature/local'])

    expect(result).toEqual({ local: ['feature/local'], remote: [], missing: [] })
    expect(shellCommands).toEqual(['git show-ref --verify --quiet refs/heads/feature/local'])
  })

  it('classifies remote-only', async () => {
    missingLocally('feature/remote')

    expect(await classifyFeatureBranches(['feature/remote'])).toEqual({
      local: [],
      remote: ['feature/remote'],
      missing: [],
    })
  })

  it('reports every missing name', async () => {
    for (const branch of ['feature/a', 'feature/b']) {
      missingLocally(branch)
      missingOnOrigin(branch)
    }

    expect(await classifyFeatureBranches(['feature/a', 'feature/local', 'feature/b'])).toEqual({
      local: ['feature/local'],
      remote: [],
      missing: ['feature/a', 'feature/b'],
    })
  })
})

describe('readUpstream', () => {
  let tmp: string

  afterEach(async () => {
    const { $ } = await import('zx')

    $.cwd = undefined
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it('reads an upstream that is gone', async () => {
    realZx.enabled = true

    const { $ } = await import('zx')

    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'read-upstream-')))

    const origin = path.join(tmp, 'origin.git')
    const clone = path.join(tmp, 'clone')

    const git = (cwd: string) => {
      return $({
        cwd,
        quiet: true,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: 't',
          GIT_AUTHOR_EMAIL: 't@t',
          GIT_COMMITTER_NAME: 't',
          GIT_COMMITTER_EMAIL: 't@t',
        },
      })
    }

    await git(tmp)`git init -q --bare -b main ${origin}`
    await git(tmp)`git clone -q ${origin} ${clone}`
    await git(clone)`git switch -q -c main`
    await git(clone)`git commit -q --allow-empty -m init`
    await git(clone)`git push -q origin main`
    await git(clone)`git switch -q -c feature/x`
    await git(clone)`git push -q -u origin feature/x`
    await git(clone)`git switch -q -c feature/never-pushed`

    $.cwd = clone

    expect(await readUpstream('feature/x')).toBe('origin/feature/x')
    expect(await readUpstream('feature/never-pushed')).toBeUndefined()

    await git(clone)`git push -q origin --delete feature/x`

    expect(await readUpstream('feature/x')).toBe('origin/feature/x')
  })
})
