import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { fetchOpenPRsByHead, fetchPRByNumber } from 'src/integrations/gh'
import { agentMode } from 'src/lib/agent-mode'
import { commandEcho } from 'src/lib/command-echo'
import { StructuredRefusalError } from 'src/lib/errors/structured-refusal-error'
import { assertManagementContext } from 'src/lib/git-guard'
import { jsonOutput } from 'src/lib/json-output'

import { ghReleaseDeliver } from '../gh-release-deliver'

// The repo's git flow is read from infra-kit.json, which this suite's mocks never serve.
vi.mock('src/lib/git-flow', async (importOriginal) => {
  return {
    ...(await importOriginal<typeof import('src/lib/git-flow')>()),
    resolveGitFlow: vi.fn(async () => {
      return 'dev'
    }),
    resolveIntegrationBranch: vi.fn(async () => {
      return 'dev'
    }),
  }
})

/**
 * `release deliver` is CLI-only (plan §3.3): under agent mode it refuses REGARDLESS of `--yes`,
 * from a site-local guard placed before the shared `confirmOrExit` — whose own `confirmedCommand`
 * short-circuit must keep working for every other command. A `--json` human without `--yes` still
 * gets the ordinary `confirmation_required`, which is how the guard's placement is pinned.
 */

vi.mock('src/integrations/gh', async (importOriginal) => {
  return {
    ...(await importOriginal<typeof import('src/integrations/gh')>()),
    fetchOpenPRsByHead: vi.fn(),
    fetchPRByHead: vi.fn(),
    fetchPRByNumber: vi.fn(),
    getReleasePRsWithInfo: vi.fn(),
    fetchPRMergeInfo: vi.fn(),
    listDispatchRuns: vi.fn(),
  }
})

vi.mock('src/integrations/jira', async (importOriginal) => {
  return {
    ...(await importOriginal<typeof import('src/integrations/jira')>()),
    deliverJiraRelease: vi.fn(),
    loadJiraConfigOptional: vi.fn(),
  }
})

vi.mock('src/lib/git-guard', () => {
  return { assertManagementContext: vi.fn() }
})

vi.mock('src/integrations/git', () => {
  return {
    deleteLocalBranch: vi.fn(),
    deleteRemoteBranch: vi.fn(),
    getCurrentBranch: vi.fn(),
    getProjectRoot: vi.fn(),
  }
})

vi.mock('src/lib/worktrees', () => {
  return { removeReleaseWorktreeIfPresent: vi.fn() }
})

vi.mock('src/lib/logger', () => {
  return { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }
})

// The `--json` human reaches the merge preflight (it sits before the confirm), whose RC probe
// parses `gh pr list` stdout — an empty list keeps that leg on its no-RC-merged path.
vi.mock('zx', () => {
  return {
    $: Object.assign(
      vi.fn(() => {
        return Promise.resolve({ stdout: '[]' })
      }),
      { quiet: false },
    ),
  }
})

vi.mock('../merge-preflight', () => {
  return { assertDeliveryMergesClean: vi.fn() }
})

// Real git is their behaviour; each has its own real-git suite.
vi.mock('../local-drift', () => {
  return { reportLocalDrift: vi.fn() }
})

vi.mock('../sync-main-into-dev', () => {
  return {
    syncMainIntoDev: vi.fn(async () => {
      return 'merged'
    }),
  }
})

vi.mock('../refresh-local-branches', () => {
  return {
    refreshLocalBranches: vi.fn(async () => {
      return []
    }),
  }
})

vi.mock('../prod-deploy-once', () => {
  return {
    dispatchProdDeployOnce: vi.fn(async () => {
      return { id: null, url: null, reused: false, conclusion: null }
    }),
  }
})

vi.mock('@inquirer/confirm')

const deliver = (confirmedCommand: boolean): Promise<unknown> => {
  return ghReleaseDeliver({ version: '1.2.5', confirmedCommand }).catch((e: unknown) => {
    return e
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  commandEcho.reset()
  vi.mocked(assertManagementContext).mockResolvedValue(undefined)
  const releasePr = {
    number: 42,
    state: 'OPEN',
    title: 'Release v1.2.5',
    baseRefName: 'dev',
    headRefName: 'release/v1.2.5',
  } as const

  vi.mocked(fetchOpenPRsByHead).mockResolvedValue([releasePr])
  vi.mocked(fetchPRByNumber).mockResolvedValue(releasePr)
})

afterEach(() => {
  agentMode.source = null
  jsonOutput.enabled = false
})

describe('gh-release-deliver — CLI-only under agent mode', () => {
  it.each(['flag', 'env'] as const)('refuses under source %s even WITH --yes, and touches nothing', async (source) => {
    agentMode.source = source

    const error = await deliver(true)

    expect(error).toBeInstanceOf(StructuredRefusalError)
    expect((error as StructuredRefusalError).structuredContent).toEqual({ status: 'refused', agentMode: source })
    expect((error as StructuredRefusalError).exitCode).toBe(2)
    // The remediation is a hand-off, never an action the agent could take itself.
    expect((error as StructuredRefusalError).remediation).toContain('ask a human to run')
    expect((error as StructuredRefusalError).remediation).not.toContain('--yes')
  })

  it('the refusal sits BEFORE the confirm: a --json human without --yes gets confirmation_required instead', async () => {
    jsonOutput.enabled = true

    const error = await deliver(false)

    expect(error).toBeInstanceOf(StructuredRefusalError)

    expect((error as StructuredRefusalError).structuredContent).toMatchObject({
      status: 'confirmation_required',
      agentMode: null,
    })

    expect((error as StructuredRefusalError).structuredContent.message).toContain('deliver version release/v1.2.5')
  })
})
