import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import {
  NO_OPEN_RELEASE_PRS_OPERATION,
  fetchOpenPRsByHead,
  fetchPRByHead,
  fetchPRByNumber,
  getReleasePRsWithInfo,
} from 'src/integrations/gh'
import type { PRStatus } from 'src/integrations/gh'
import { deleteLocalBranch, deleteRemoteBranch, getCurrentBranch } from 'src/integrations/git'
import { deliverJiraRelease, loadJiraConfigOptional } from 'src/integrations/jira'
import { commandEcho } from 'src/lib/command-echo'
import { OperationError } from 'src/lib/errors/operation-error'
import { StructuredRefusalError } from 'src/lib/errors/structured-refusal-error'
import { resolveGitFlow } from 'src/lib/git-flow'
import { assertManagementContext } from 'src/lib/git-guard'
import { jsonOutput } from 'src/lib/json-output'
import { logger } from 'src/lib/logger'
import { pickReleaseBranch } from 'src/lib/prompts/release-picker'

import { ghReleaseDeliver, ghReleaseDeliverMcpTool } from '../gh-release-deliver'
import { dispatchProdDeployOnce } from '../prod-deploy-once'
import type { DeployRun } from '../prod-deploy-once'
import { refreshLocalBranches } from '../refresh-local-branches'
import { syncMainIntoDev } from '../sync-main-into-dev'

/**
 * The post-confirm sequence: sync before the prod dispatch, dispatch before cleanup and Jira, and
 * every failure carrying the resume command. Sync and dispatch are mocked here — their ref
 * arithmetic is proven against real git in their own suites — so these cases assert order only.
 */

vi.mock('src/lib/git-flow', async (importOriginal) => {
  return {
    ...(await importOriginal<typeof import('src/lib/git-flow')>()),
    resolveGitFlow: vi.fn(),
  }
})

const gh = vi.hoisted(() => {
  return { commands: [] as string[], openRc: [] as unknown[], mergedRc: [] as unknown[] }
})

vi.mock('zx', () => {
  const $ = vi.fn((strings: TemplateStringsArray, ...values: unknown[]) => {
    const command = strings
      .map((part, i) => {
        return i < values.length ? part + String(values[i]) : part
      })
      .join('')

    gh.commands.push(command)

    if (command.includes('--state merged')) return Promise.resolve({ stdout: JSON.stringify(gh.mergedRc) })
    if (command.includes('--state open')) return Promise.resolve({ stdout: JSON.stringify(gh.openRc) })

    return Promise.resolve({ stdout: '[]' })
  })

  return { $: Object.assign($, { quiet: false }) }
})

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

vi.mock('../merge-preflight', () => {
  return { assertDeliveryMergesClean: vi.fn() }
})

vi.mock('../local-drift', () => {
  return { reportLocalDrift: vi.fn() }
})

vi.mock('../sync-main-into-dev', () => {
  return { syncMainIntoDev: vi.fn() }
})

vi.mock('../prod-deploy-once', () => {
  return { dispatchProdDeployOnce: vi.fn() }
})

vi.mock('../refresh-local-branches', () => {
  return { refreshLocalBranches: vi.fn() }
})

vi.mock('src/lib/worktrees', () => {
  return { removeReleaseWorktreeIfPresent: vi.fn() }
})

vi.mock('src/lib/prompts/release-picker', () => {
  return { pickReleaseBranch: vi.fn() }
})

vi.mock('src/lib/logger', () => {
  return { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }
})

const BRANCH = 'release/v1.2.5'
const RESUME = 'infra-kit release deliver --version 1.2.5 --yes'
const RC = { number: 7, state: 'MERGED', title: 'Release v1.2.5 (RC)', baseRefName: 'main', headRefName: 'dev' }
const DISPATCHED: DeployRun = { id: null, url: null, reused: false, conclusion: null }

const pr = (overrides: Partial<PRStatus> = {}): PRStatus => {
  return { number: 42, state: 'OPEN', title: 'Release v1.2.5', baseRefName: 'dev', headRefName: BRANCH, ...overrides }
}

const stubReleasePr = (releasePr: PRStatus): void => {
  vi.mocked(fetchOpenPRsByHead).mockResolvedValue(releasePr.state === 'OPEN' ? [releasePr] : [])
  vi.mocked(fetchPRByHead).mockResolvedValue(releasePr)
  vi.mocked(fetchPRByNumber).mockResolvedValue(releasePr)
}

const deliver = (version = '1.2.5', confirmedCommand = true): Promise<unknown> => {
  return ghReleaseDeliver({ version, confirmedCommand }).catch((e: unknown) => {
    return e
  })
}

const dispatchCommands = (): string[] => {
  return gh.commands.filter((command) => {
    return command.startsWith('gh workflow run')
  })
}

const callOrder = (fn: unknown): number => {
  return vi.mocked(fn as () => unknown).mock.invocationCallOrder[0] ?? Number.NaN
}

beforeEach(() => {
  vi.clearAllMocks()
  gh.commands = []
  gh.openRc = []
  // A regular release whose RC PR already merged: the landing PR the dispatch keys on.
  gh.mergedRc = [RC]
  commandEcho.reset()
  vi.mocked(resolveGitFlow).mockResolvedValue('dev')
  vi.mocked(assertManagementContext).mockResolvedValue(undefined)
  vi.mocked(getCurrentBranch).mockResolvedValue('main')
  vi.mocked(loadJiraConfigOptional).mockResolvedValue(null)
  vi.mocked(syncMainIntoDev).mockResolvedValue('merged')
  vi.mocked(dispatchProdDeployOnce).mockResolvedValue(DISPATCHED)
  vi.mocked(refreshLocalBranches).mockResolvedValue([])
  stubReleasePr(pr())
})

afterEach(() => {
  jsonOutput.enabled = false
})

describe('gh-release-deliver — step order', () => {
  it('hotfix, flow dev: syncs main into dev before dispatching, keyed on the release PR', async () => {
    stubReleasePr(pr({ baseRefName: 'main' }))

    const result = await deliver()

    expect(result).toMatchObject({ structuredContent: { type: 'hotfix', devSync: 'merged' } })
    expect(callOrder(syncMainIntoDev)).toBeLessThan(callOrder(dispatchProdDeployOnce))
    expect(callOrder(dispatchProdDeployOnce)).toBeLessThan(callOrder(deleteLocalBranch))

    expect(dispatchProdDeployOnce).toHaveBeenCalledWith(
      expect.objectContaining({ landingPrNumber: 42, resumeCommand: RESUME }),
    )
  })

  it('regular, flow dev: syncs before dispatching, keyed on the merged RC PR', async () => {
    const result = await deliver()

    expect(result).toMatchObject({ structuredContent: { type: 'regular', devSync: 'merged' } })
    expect(callOrder(syncMainIntoDev)).toBeLessThan(callOrder(dispatchProdDeployOnce))
    expect(dispatchProdDeployOnce).toHaveBeenCalledWith(expect.objectContaining({ landingPrNumber: 7 }))
  })

  it('flow main: never syncs dev, and reports devSync "none"', async () => {
    vi.mocked(resolveGitFlow).mockResolvedValue('main')
    stubReleasePr(pr({ baseRefName: 'main' }))

    const result = await deliver()

    expect(syncMainIntoDev).not.toHaveBeenCalled()
    expect(dispatchProdDeployOnce).toHaveBeenCalledWith(expect.objectContaining({ landingPrNumber: 42 }))
    expect(result).toMatchObject({ structuredContent: { devSync: 'none', deployRun: DISPATCHED } })
  })

  it('regular: refuses to dispatch when no merged RC PR carries the release title', async () => {
    gh.openRc = [{ ...RC, state: 'OPEN' }]
    gh.mergedRc = []

    const error = await deliver()

    expect(error).toBeInstanceOf(OperationError)
    expect((error as OperationError).operation).toBe('find the dev → main PR that landed 1.2.5 on main')
    expect(dispatchProdDeployOnce).not.toHaveBeenCalled()
  })
})

describe('gh-release-deliver — failures carry the resume command', () => {
  it('a rejected sync dispatches nothing and ends with the resume command, never "undefined"', async () => {
    vi.mocked(syncMainIntoDev).mockRejectedValue(
      new OperationError(undefined, { operation: 'sync main into dev: push 3f2a1b4c to origin/dev', remediation: 'x' }),
    )

    const error = await deliver()

    expect(error).toBeInstanceOf(OperationError)
    expect((error as OperationError).message).toMatch(/resume: infra-kit release deliver --version 1\.2\.5 --yes$/)
    expect((error as OperationError).message).not.toContain('undefined')
    expect(dispatchProdDeployOnce).not.toHaveBeenCalled()
    expect(deleteLocalBranch).not.toHaveBeenCalled()
    expect(dispatchCommands()).toEqual([])
    expect(refreshLocalBranches).not.toHaveBeenCalled()
  })

  it.each([
    ['a plain Error', new Error('boom'), 'failed to deliver release release/v1.2.5'],
    [
      'an OperationError without remediation',
      new OperationError(undefined, { operation: 'sync main into dev' }),
      'failed to sync main into dev',
    ],
  ])('wraps %s with the resume command and no "undefined"', async (_label, rejection, head) => {
    vi.mocked(syncMainIntoDev).mockRejectedValue(rejection)

    const message = ((await deliver()) as OperationError).message

    expect(message.startsWith(head)).toBe(true)
    expect(message).toMatch(/then resume: infra-kit release deliver --version 1\.2\.5 --yes$/)
    expect(message).not.toContain('undefined')
  })

  it('does not double a resume command the step already named', async () => {
    vi.mocked(syncMainIntoDev).mockRejectedValue(
      new OperationError(undefined, { operation: 'sync main into dev', remediation: `fix it, then resume: ${RESUME}` }),
    )

    const message = ((await deliver()) as OperationError).message

    expect(message.split(RESUME)).toHaveLength(2)
  })

  it('a rejected dispatch (failed prior run) skips branch cleanup and the Jira release', async () => {
    vi.mocked(loadJiraConfigOptional).mockResolvedValue({} as never)

    vi.mocked(dispatchProdDeployOnce).mockRejectedValue(
      new OperationError(undefined, {
        operation: 'deliver: prod deploy run #501 ended failure',
        remediation: `re-run it (gh run rerun 501 --failed), then resume: ${RESUME}`,
      }),
    )

    const error = await deliver()

    expect((error as OperationError).message).toContain('gh run rerun 501 --failed')
    expect(deleteLocalBranch).not.toHaveBeenCalled()
    expect(deleteRemoteBranch).not.toHaveBeenCalled()
    expect(loadJiraConfigOptional).not.toHaveBeenCalled()
    expect(deliverJiraRelease).not.toHaveBeenCalled()
    expect(refreshLocalBranches).not.toHaveBeenCalled()
  })
})

describe('gh-release-deliver — local branch refresh', () => {
  it('flow dev: refreshes main and dev once, after the dispatch and the Jira step', async () => {
    vi.mocked(loadJiraConfigOptional).mockResolvedValue({} as never)

    const result = await deliver()

    expect(result).toMatchObject({ structuredContent: { success: true } })
    expect(refreshLocalBranches).toHaveBeenCalledExactlyOnceWith(expect.any(String), ['main', 'dev'])
    expect(callOrder(dispatchProdDeployOnce)).toBeLessThan(callOrder(refreshLocalBranches))
    expect(callOrder(deliverJiraRelease)).toBeLessThan(callOrder(refreshLocalBranches))
  })

  it('flow main: refreshes main only', async () => {
    vi.mocked(resolveGitFlow).mockResolvedValue('main')
    stubReleasePr(pr({ baseRefName: 'main' }))

    await deliver()

    expect(refreshLocalBranches).toHaveBeenCalledExactlyOnceWith(expect.any(String), ['main'])
    expect(callOrder(dispatchProdDeployOnce)).toBeLessThan(callOrder(refreshLocalBranches))
  })
})

describe('gh-release-deliver — resume UX', () => {
  it('an empty release-PR list in the picker path names the --version resume', async () => {
    vi.mocked(getReleasePRsWithInfo).mockRejectedValue(
      new OperationError(undefined, {
        operation: NO_OPEN_RELEASE_PRS_OPERATION,
        remediation: 'open a release PR first',
      }),
    )

    const error = await deliver('')

    expect(error).toBeInstanceOf(OperationError)
    expect((error as OperationError).operation).toBe(NO_OPEN_RELEASE_PRS_OPERATION)
    expect((error as OperationError).message).toContain('infra-kit release deliver --version <version>')
    expect(pickReleaseBranch).not.toHaveBeenCalled()
  })

  it('any other release-PR listing failure passes through unchanged', async () => {
    const original = new OperationError(undefined, { operation: 'list release PRs', remediation: 'gh auth status' })

    vi.mocked(getReleasePRsWithInfo).mockRejectedValue(original)

    expect(await deliver('')).toBe(original)
  })

  it('asks to resume, not to deliver, when the release PR is already merged', async () => {
    jsonOutput.enabled = true
    stubReleasePr(pr({ state: 'MERGED', baseRefName: 'main' }))

    const error = await deliver('1.2.5', false)

    expect(error).toBeInstanceOf(StructuredRefusalError)

    expect((error as StructuredRefusalError).structuredContent.message).toContain(
      `Resume delivery of ${BRANCH} to production? Its PR is already merged; completed steps are skipped.`,
    )
  })

  it('incident replay: merged hotfix PR and a reused prod run → sync, cleanup and Jira all run, nothing dispatched', async () => {
    const reused: DeployRun = {
      id: 501,
      url: 'https://github.com/o/r/actions/runs/501',
      reused: true,
      conclusion: 'success',
    }

    stubReleasePr(pr({ state: 'MERGED', baseRefName: 'main' }))
    vi.mocked(dispatchProdDeployOnce).mockResolvedValue(reused)
    vi.mocked(loadJiraConfigOptional).mockResolvedValue({} as never)

    const result = await deliver()

    expect(result).toMatchObject({ structuredContent: { type: 'hotfix', success: true, deployRun: reused } })
    expect(syncMainIntoDev).toHaveBeenCalledOnce()
    expect(deleteLocalBranch).toHaveBeenCalledWith(BRANCH)
    expect(deleteRemoteBranch).toHaveBeenCalledWith(BRANCH)
    expect(deliverJiraRelease).toHaveBeenCalledWith({ versionName: 'v1.2.5' }, {})
    expect(dispatchCommands()).toEqual([])

    expect(
      gh.commands.filter((command) => {
        return command.startsWith('gh pr merge')
      }),
    ).toEqual([])
  })
})

describe('gh-release-deliver — release branch left checked out', () => {
  it('warns with the switch-and-delete command instead of silently keeping the branch', async () => {
    vi.mocked(getCurrentBranch).mockResolvedValue(BRANCH)

    await deliver()

    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(`git switch dev && git branch -D ${BRANCH}`))
    expect(deleteLocalBranch).not.toHaveBeenCalled()
    expect(deleteRemoteBranch).toHaveBeenCalledWith(BRANCH)
  })
})

describe('gh-release-deliver — structured result', () => {
  it('carries deployRun and devSync, and matches the declared output schema', async () => {
    const result = (await deliver()) as { structuredContent: unknown }

    expect(result.structuredContent).toMatchObject({ deployRun: DISPATCHED, devSync: 'merged' })

    expect(() => {
      return z.strictObject(ghReleaseDeliverMcpTool.outputSchema).parse(result.structuredContent)
    }).not.toThrow()
  })
})
