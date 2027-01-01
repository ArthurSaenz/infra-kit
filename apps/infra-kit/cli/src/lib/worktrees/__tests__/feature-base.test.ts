import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { FakeCommandResult } from 'src/integrations/git/__tests__/zx-command-mock'
import { resolveGitFlow } from 'src/lib/git-flow'

import { defaultFeatureBase, planNewFeatureBranch, resolveFeatureBase } from '../feature-base'

/**
 * Which branch a new feature branch is cut from, and the refusal when that base is not on origin.
 *
 * @example
 * await resolveFeatureBase('1.4.0') // => 'release/v1.4.0'
 */

vi.mock('src/lib/git-flow', async (importOriginal) => {
  return {
    ...(await importOriginal<typeof import('src/lib/git-flow')>()),
    resolveGitFlow: vi.fn(),
  }
})

const shellCommands = vi.hoisted(() => {
  return [] as string[]
})

const exitCodes = vi.hoisted(() => {
  return new Map<string, number>()
})

const stdouts = vi.hoisted(() => {
  return new Map<string, string>()
})

vi.mock('zx', async (importOriginal) => {
  const actual = await importOriginal<typeof import('zx')>()
  const { zxCommandMock } = await import('src/integrations/git/__tests__/zx-command-mock')

  return {
    ...actual,
    $: zxCommandMock((command): FakeCommandResult => {
      shellCommands.push(command)

      return { stdout: stdouts.get(command) ?? '', exitCode: exitCodes.get(command) ?? 0 }
    }),
  }
})

const DEV_PROBE = 'git ls-remote --exit-code origin refs/heads/dev'
const ORIGIN_HEAD = 'git symbolic-ref --quiet --short refs/remotes/origin/HEAD'

beforeEach(() => {
  vi.clearAllMocks()
  shellCommands.length = 0
  exitCodes.clear()
  stdouts.clear()
  vi.mocked(resolveGitFlow).mockResolvedValue('dev')
})

describe('defaultFeatureBase / resolveFeatureBase', () => {
  it('defaults the base to dev and resolves a release ref to its branch', async () => {
    expect(await resolveFeatureBase(undefined)).toBe('dev')
    expect(await resolveFeatureBase('1.4.0')).toBe('release/v1.4.0')
    expect(await resolveFeatureBase('release/checkout')).toBe('release/checkout')
  })

  it('defaults to main in a gitFlow main repo, without probing origin', async () => {
    vi.mocked(resolveGitFlow).mockResolvedValue('main')

    expect(await defaultFeatureBase()).toBe('main')
    expect(shellCommands).toEqual([])
  })

  it('refuses --base dev under gitFlow main', async () => {
    vi.mocked(resolveGitFlow).mockResolvedValue('main')

    await expect(resolveFeatureBase('dev')).rejects.toThrow(/"gitFlow": "main"/)
  })

  describe('in a repo with no dev branch', () => {
    beforeEach(() => {
      exitCodes.set(DEV_PROBE, 2)
    })

    it('defaults to the branch origin/HEAD records', async () => {
      stdouts.set(ORIGIN_HEAD, 'origin/main\n')

      expect(await defaultFeatureBase()).toBe('main')
    })

    it('takes --base main as the branch, not a release named main', async () => {
      exitCodes.set(ORIGIN_HEAD, 1)

      expect(await resolveFeatureBase('main')).toBe('main')
    })

    it('takes --base <default branch> when the default is not called main', async () => {
      stdouts.set(ORIGIN_HEAD, 'origin/trunk\n')

      expect(await resolveFeatureBase('trunk')).toBe('trunk')
    })

    it('falls back to dev when origin records no default branch either', async () => {
      exitCodes.set(ORIGIN_HEAD, 1)

      expect(await defaultFeatureBase()).toBe('dev')
    })

    it('refuses rather than guessing main when origin cannot be asked whether dev exists', async () => {
      exitCodes.set(DEV_PROBE, 128)
      stdouts.set(ORIGIN_HEAD, 'origin/main\n')

      const error = await defaultFeatureBase().catch((e: unknown) => {
        return e
      })

      expect((error as Error).message).toContain('could not ask origin whether dev exists')
      expect((error as Error).message).toContain('pass --base explicitly')
    })
  })
})

describe('planNewFeatureBranch', () => {
  it('fetches the base', async () => {
    await planNewFeatureBranch({ branch: 'feature/x', base: 'dev' })

    expect(shellCommands).toContain('git fetch origin dev')
  })

  it('refuses a base missing on origin, naming the way out', async () => {
    exitCodes.set('git fetch origin release/v9.9.9', 1)

    const error = await planNewFeatureBranch({ branch: 'feature/x', base: 'release/v9.9.9' }).catch((e: unknown) => {
      return e
    })

    expect((error as Error).message).toMatch(/origin\/release\/v9\.9\.9 not found/)
    expect((error as Error).message).toContain('--base main')
  })

  it('refuses an invalid branch name before fetching the base', async () => {
    exitCodes.set('git check-ref-format --branch feature/a..b', 1)

    await expect(planNewFeatureBranch({ branch: 'feature/a..b', base: 'dev' })).rejects.toThrow(
      /not a valid branch name/,
    )

    expect(shellCommands).not.toContain('git fetch origin dev')
  })
})
