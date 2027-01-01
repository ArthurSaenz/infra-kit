import { beforeEach, describe, expect, it, vi } from 'vitest'
import { $ } from 'zx'

import { getCurrentWorktrees, getMainRepoRoot, getProjectRoot, listWorktrees } from 'src/integrations/git'
import type { WorktreeEntry } from 'src/integrations/git'
import { orcaCallerInsideTargets, probeOrca, runOrca } from 'src/integrations/orca'
import { agentMode } from 'src/lib/agent-mode'
import { commandEcho } from 'src/lib/command-echo'
import { removeWorktrees } from 'src/lib/worktrees'

import { worktreesRemove } from '../worktrees-remove'

/**
 * `--self` hands the removal off as `--feature <name>` with the branch's own case, and that hand-off
 * must find the worktree again: a feature name is no longer lowercased on the way.
 *
 * @example
 * await worktreesRemove({ confirmedCommand: true, self: true }) // inside feature/ABC-1-x
 */

const MAIN = '/repos/app'
const BRANCH = 'feature/ABC-1-x'
const FEATURE_PATH = `${MAIN}-worktrees/${BRANCH}`

vi.mock('zx', () => {
  return { $: vi.fn() }
})

vi.mock('node:fs/promises', () => {
  return {
    default: {
      realpath: vi.fn((value: string) => {
        return Promise.resolve(value)
      }),
    },
  }
})

vi.mock('src/lib/git-guard', () => {
  return { assertManagementContext: vi.fn() }
})

vi.mock('src/integrations/git', async (importOriginal) => {
  return {
    ...(await importOriginal<typeof import('src/integrations/git')>()),
    getProjectRoot: vi.fn(),
    getMainRepoRoot: vi.fn(),
    listWorktrees: vi.fn(),
    getCurrentWorktrees: vi.fn(),
  }
})

vi.mock('src/lib/infra-kit-config', () => {
  return { getInfraKitConfig: vi.fn() }
})

vi.mock('src/lib/worktrees', async (importOriginal) => {
  const actual = await importOriginal<typeof import('src/lib/worktrees')>()

  return { ...actual, removeWorktrees: vi.fn() }
})

vi.mock('src/integrations/orca', async (importOriginal) => {
  const actual = await importOriginal<typeof import('src/integrations/orca')>()

  return { ...actual, probeOrca: vi.fn(), runOrca: vi.fn(), orcaCallerInsideTargets: vi.fn() }
})

vi.mock('src/lib/logger', () => {
  return { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }
})

const entry = (path: string, branch: string): WorktreeEntry => {
  return { path, branch, detached: false, bare: false, prunable: false, locked: false }
}

beforeEach(() => {
  vi.clearAllMocks()
  commandEcho.reset()
  vi.spyOn(commandEcho, 'print').mockImplementation(() => {})
  agentMode.source = null

  // Every `git status --porcelain` answers clean.
  vi.mocked($).mockImplementation((() => {
    return () => {
      return Promise.resolve({ stdout: '' })
    }
  }) as unknown as typeof $)

  vi.mocked(getMainRepoRoot).mockResolvedValue(MAIN)
  vi.mocked(listWorktrees).mockResolvedValue([entry(MAIN, 'main'), entry(FEATURE_PATH, BRANCH)])

  vi.mocked(getCurrentWorktrees).mockImplementation(async (type) => {
    return type === 'feature' ? [BRANCH] : []
  })

  vi.mocked(probeOrca).mockResolvedValue('ready')
  vi.mocked(runOrca).mockResolvedValue({ terminal: { handle: 'term_1' } })
  vi.mocked(orcaCallerInsideTargets).mockResolvedValue(null)
  vi.mocked(removeWorktrees).mockResolvedValue({ removed: [BRANCH], failed: [] })
})

describe('worktrees remove --self on an upper-case feature branch', () => {
  it('--self inside feature/ABC-1-x hands off --feature ABC-1-x and removes feature/ABC-1-x', async () => {
    vi.mocked(getProjectRoot).mockResolvedValue(FEATURE_PATH)

    await worktreesRemove({ confirmedCommand: true, self: true })

    const handOff = vi.mocked(runOrca).mock.calls[0]?.[0] ?? []

    expect(handOff.at(-1)).toBe('sleep 2; infra-kit worktrees remove --feature ABC-1-x --yes && { sleep 3; exit; }')

    // The command the Orca tab runs, from the main checkout.
    vi.mocked(getProjectRoot).mockResolvedValue(MAIN)
    commandEcho.reset()

    await worktreesRemove({ confirmedCommand: true, feature: 'ABC-1-x' })

    expect(removeWorktrees).toHaveBeenCalledWith(expect.objectContaining({ branches: [BRANCH] }))
  })

  it('resolves --feature case-insensitively against the open feature worktrees', async () => {
    vi.mocked(getProjectRoot).mockResolvedValue(MAIN)

    await worktreesRemove({ confirmedCommand: true, feature: 'abc-1-X' })

    expect(removeWorktrees).toHaveBeenCalledWith(expect.objectContaining({ branches: [BRANCH] }))
  })
})
