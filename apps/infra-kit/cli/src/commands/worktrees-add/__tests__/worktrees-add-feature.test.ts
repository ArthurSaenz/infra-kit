import { beforeEach, describe, expect, it, vi } from 'vitest'

import { getReleasePRsWithInfo } from 'src/integrations/gh'
import { getCurrentWorktrees, getMainRepoRoot, getProjectRoot } from 'src/integrations/git'
import type { FakeCommandResult } from 'src/integrations/git/__tests__/zx-command-mock'
import { agentMode } from 'src/lib/agent-mode'
import { commandEcho } from 'src/lib/command-echo'
import { StructuredRefusalError } from 'src/lib/errors/structured-refusal-error'
import { assertManagementContext } from 'src/lib/git-guard'
import { getInfraKitConfig } from 'src/lib/infra-kit-config'

import { worktreesAdd } from '../worktrees-add'

/**
 * The feature leg of `worktrees add` for named branches: which of the two `git worktree add` forms an
 * existing branch gets, and that a mixed release+feature call stops before git. Branch creation
 * belongs to `feature create`; the bare-`--feature` picker has its own file.
 *
 * @example
 * await worktreesAdd({ confirmedCommand: true, feature: 'checkout-v2' })
 */

const shellCommands = vi.hoisted(() => {
  return [] as string[]
})

/** Commands whose probe exits non-zero; everything else answers 0. */
const failing = vi.hoisted(() => {
  return new Set<string>()
})

/** Commands that exit with a specific code; overrides {@link failing}. */
const exitCodes = vi.hoisted(() => {
  return new Map<string, number>()
})

/** Commands that print something; everything else prints nothing. */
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

      return { stdout: stdouts.get(command) ?? '', exitCode: exitCodes.get(command) ?? (failing.has(command) ? 1 : 0) }
    }),
  }
})

vi.mock('src/lib/git-guard', () => {
  return { assertManagementContext: vi.fn() }
})

vi.mock('src/integrations/git', async (importOriginal) => {
  return {
    ...(await importOriginal<typeof import('src/integrations/git')>()),
    getCurrentWorktrees: vi.fn(),
    getMainRepoRoot: vi.fn(),
    getProjectRoot: vi.fn(),
  }
})

vi.mock('src/lib/infra-kit-config', () => {
  return { getInfraKitConfig: vi.fn() }
})

vi.mock('src/integrations/gh', () => {
  return { getReleasePRsWithInfo: vi.fn() }
})

vi.mock('src/lib/logger', () => {
  return { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }
})

const PROJECT_ROOT = '/workspace/project-root'
const WORKTREE_DIR = `${PROJECT_ROOT}-worktrees`
const FEATURE = 'feature/checkout-v2'
const FEATURE_PATH = `${WORKTREE_DIR}/${FEATURE}`

const gitAdds = () => {
  return shellCommands.filter((command) => {
    return command.startsWith('git worktree add')
  })
}

/** A branch on origin only: no local ref, but `git fetch origin <branch>` succeeds. */
const branchIsRemote = (branch: string) => {
  failing.add(`git show-ref --verify --quiet refs/heads/${branch}`)
}

beforeEach(() => {
  vi.clearAllMocks()
  shellCommands.length = 0
  failing.clear()
  stdouts.clear()
  exitCodes.clear()
  commandEcho.reset()
  vi.spyOn(commandEcho, 'print').mockImplementation(() => {})
  agentMode.source = 'flag'

  vi.mocked(assertManagementContext).mockResolvedValue(undefined)
  vi.mocked(getCurrentWorktrees).mockResolvedValue([])
  vi.mocked(getProjectRoot).mockResolvedValue(PROJECT_ROOT)
  vi.mocked(getMainRepoRoot).mockResolvedValue(PROJECT_ROOT)
  vi.mocked(getReleasePRsWithInfo).mockResolvedValue([])

  vi.mocked(getInfraKitConfig).mockResolvedValue({
    envManagement: { provider: 'doppler', config: { name: 'test' } },
  })
})

describe('worktrees add --feature', () => {
  // Regression: a failed install was logged as "git worktree add failed" and the result said only
  // `count: 0` — while the worktree stayed registered, so a re-run skipped it and never installed.
  it('reports a worktree whose install failed as its own stage, naming where to run it', async () => {
    failing.add('pnpm install')

    try {
      const result = await worktreesAdd({ confirmedCommand: true, feature: 'checkout-v2' })

      expect(result.structuredContent.createdWorktrees).toEqual([])

      expect(result.structuredContent.failedWorktrees).toEqual([
        { branch: FEATURE, stage: 'install', reason: expect.stringContaining(FEATURE_PATH) },
      ])
    } finally {
      failing.delete('pnpm install')
    }
  })

  it('tracks an existing remote branch', async () => {
    branchIsRemote(FEATURE)

    const result = await worktreesAdd({ confirmedCommand: true, feature: 'checkout-v2' })

    expect(gitAdds()).toEqual([`git worktree add --track -b ${FEATURE} ${FEATURE_PATH} origin/${FEATURE}`])

    expect(result.structuredContent).toMatchObject({
      features: [{ branch: FEATURE, base: `origin/${FEATURE}`, source: 'remote' }],
    })
  })

  it('checks out an existing local branch as-is', async () => {
    await worktreesAdd({ confirmedCommand: true, feature: 'checkout-v2' })

    expect(gitAdds()).toEqual([`git worktree add ${FEATURE_PATH} ${FEATURE}`])
  })

  it('skips a feature that already has a worktree', async () => {
    vi.mocked(getCurrentWorktrees).mockImplementation(async (type) => {
      return type === 'feature' ? [FEATURE] : []
    })

    const result = await worktreesAdd({ confirmedCommand: true, feature: 'checkout-v2' })

    expect(gitAdds()).toEqual([])
    expect(result.structuredContent).toMatchObject({ createdWorktrees: [], features: [] })
  })

  it('refuses a call that mixes release and feature targets', async () => {
    await expect(worktreesAdd({ confirmedCommand: true, feature: 'checkout-v2', versions: '1.2.5' })).rejects.toThrow(
      /cannot be combined/,
    )

    expect(shellCommands).toEqual([])
  })

  it('names each existing branch in the confirmation preview', async () => {
    branchIsRemote(FEATURE)

    const error = await worktreesAdd({ confirmedCommand: false, feature: 'checkout-v2' }).catch((e: unknown) => {
      return e
    })

    expect(error).toBeInstanceOf(StructuredRefusalError)
    expect((error as StructuredRefusalError).structuredContent.message).toContain(`${FEATURE}: existing remote branch`)
    expect(gitAdds()).toEqual([])
  })
})
