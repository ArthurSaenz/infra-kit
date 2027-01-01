import process from 'node:process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { buildProgram } from 'src/entry/program/program'
import { getMainRepoRoot, getProjectRoot } from 'src/integrations/git'
import type { FakeCommandResult } from 'src/integrations/git/__tests__/zx-command-mock'
import { agentMode } from 'src/lib/agent-mode'
import { commandEcho } from 'src/lib/command-echo'
import { emit } from 'src/lib/json-output'

import { featureCreate } from '../feature-create'

/**
 * The push leg of `feature create`: on by default with an upstream, off under `--no-push`, and a failed
 * push that keeps the local branch so the re-run only pushes. The fake git below is stateful — a
 * created branch becomes a local ref, a successful push an origin ref with an upstream — so a re-run
 * sees what the first run left.
 *
 * @example
 * await featureCreate({ confirmedCommand: true, name: 'checkout v2' }) // → git push -u origin feature/checkout-v2
 */

vi.mock('src/lib/git-flow', async (importOriginal) => {
  return {
    ...(await importOriginal<typeof import('src/lib/git-flow')>()),
    resolveGitFlow: vi.fn(async () => {
      return 'dev'
    }),
  }
})

const git = vi.hoisted(() => {
  return {
    commands: [] as string[],
    local: new Set<string>(),
    remote: new Set<string>(),
    upstreams: new Map<string, string>(),
    pushFails: false,
  }
})

const CREATE = /^git branch --no-track (\S+) /
const PUSH = /^git push -u origin (\S+)$/
const UPSTREAM = /^git for-each-ref --format=%\(upstream:short\) refs\/heads\/(\S+)$/

const answer = (command: string): FakeCommandResult => {
  const created = CREATE.exec(command)?.[1]
  const pushed = PUSH.exec(command)?.[1]
  const upstreamOf = UPSTREAM.exec(command)?.[1]

  if (created) git.local.add(created)

  if (pushed) {
    if (git.pushFails) return { exitCode: 1, stderr: 'fatal: could not read from remote repository' }

    git.remote.add(pushed)
    git.upstreams.set(pushed, `origin/${pushed}`)
  }

  if (upstreamOf) return { stdout: git.upstreams.get(upstreamOf) ?? '' }

  if (command === 'git ls-remote --heads origin') {
    return {
      stdout: [...git.remote]
        .map((branch) => {
          return `0000\trefs/heads/${branch}`
        })
        .join('\n'),
    }
  }

  if (command === 'git for-each-ref --format=%(refname) refs/heads/feature/') {
    return {
      stdout: [...git.local]
        .map((branch) => {
          return `refs/heads/${branch}`
        })
        .join('\n'),
    }
  }

  return {}
}

vi.mock('zx', async (importOriginal) => {
  const actual = await importOriginal<typeof import('zx')>()
  const { zxCommandMock } = await import('src/integrations/git/__tests__/zx-command-mock')

  return {
    ...actual,
    $: zxCommandMock((command) => {
      git.commands.push(command)

      return answer(command)
    }),
  }
})

vi.mock('src/integrations/git', async (importOriginal) => {
  return {
    ...(await importOriginal<typeof import('src/integrations/git')>()),
    getProjectRoot: vi.fn(),
    getMainRepoRoot: vi.fn(),
  }
})

vi.mock('src/lib/json-output', async (importOriginal) => {
  return { ...(await importOriginal<typeof import('src/lib/json-output')>()), emit: vi.fn() }
})

vi.mock('src/integrations/gh', () => {
  return {
    getReleasePRsWithInfo: vi.fn(async () => {
      return []
    }),
  }
})

vi.mock('src/lib/logger', () => {
  return { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }
})

vi.mock('src/lib/config-bootstrap', () => {
  return { ensureUserProjectConfig: vi.fn(async () => {}) }
})

const BRANCH = 'feature/checkout-v2'

const pushes = (): string[] => {
  return git.commands.filter((command) => {
    return command.startsWith('git push')
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  git.commands.length = 0
  git.local.clear()
  git.remote.clear()
  git.upstreams.clear()
  git.pushFails = false
  commandEcho.reset()
  vi.spyOn(commandEcho, 'print').mockImplementation(() => {})
  agentMode.source = 'flag'
  vi.mocked(getProjectRoot).mockResolvedValue('/repos/app')
  vi.mocked(getMainRepoRoot).mockResolvedValue('/repos/app')
})

afterEach(() => {
  agentMode.source = null
  process.exitCode = undefined
})

describe('feature create — push', () => {
  it('pushes with -u origin by default', async () => {
    const result = await featureCreate({ confirmedCommand: true, name: 'checkout v2' })

    expect(pushes()).toEqual([`git push -u origin ${BRANCH}`])
    expect(result.structuredContent.pushed).toBe(true)
    expect(git.upstreams.get(BRANCH)).toBe(`origin/${BRANCH}`)
  })

  it('--no-push runs no git push', async () => {
    const result = await featureCreate({ confirmedCommand: true, name: 'checkout v2', push: false })

    expect(pushes()).toEqual([])
    expect(git.local.has(BRANCH)).toBe(true)
    expect(result.structuredContent).toMatchObject({ pushed: false })
    expect(result.structuredContent).not.toHaveProperty('pushError')
  })

  it('s2 after an earlier --no-push pushes only', async () => {
    await featureCreate({ confirmedCommand: true, name: 'checkout v2', push: false })
    git.commands.length = 0

    const result = await featureCreate({ confirmedCommand: true, name: 'checkout v2' })

    expect(
      git.commands.filter((command) => {
        return command.startsWith('git branch')
      }),
    ).toEqual([])

    expect(pushes()).toEqual([`git push -u origin ${BRANCH}`])
    expect(result.structuredContent).toMatchObject({ state: 'exists_local', pushed: true })
  })

  it('push failure → partial_failure exit 1, branch kept, re-run is push-only', async () => {
    git.pushFails = true

    await buildProgram().parseAsync(['node', 'infra-kit', 'feature', 'create', 'checkout v2', '--yes', '--agent'])

    expect(process.exitCode).toBe(1)

    expect(vi.mocked(emit).mock.calls.at(-1)?.[0]).toEqual({
      structuredContent: expect.objectContaining({
        status: 'partial_failure',
        branch: BRANCH,
        state: 'new',
        pushed: false,
        pushError: expect.stringContaining('could not read from remote'),
      }),
    })

    expect(git.local.has(BRANCH)).toBe(true)

    git.pushFails = false
    git.commands.length = 0
    process.exitCode = undefined

    const rerun = await featureCreate({ confirmedCommand: true, name: 'checkout v2' })

    expect(rerun.structuredContent).toMatchObject({ state: 'exists_local', pushed: true })

    expect(
      git.commands.filter((command) => {
        return command.startsWith('git branch') || command.startsWith('git push')
      }),
    ).toEqual([`git push -u origin ${BRANCH}`])
  })
})
