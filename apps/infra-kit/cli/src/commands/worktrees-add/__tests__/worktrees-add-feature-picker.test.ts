import input from '@inquirer/input'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { buildProgram } from 'src/entry/program/program'
import { getCurrentWorktrees, getMainRepoRoot, getProjectRoot } from 'src/integrations/git'
import type { FakeCommandResult } from 'src/integrations/git/__tests__/zx-command-mock'
import { agentMode } from 'src/lib/agent-mode'
import { commandEcho } from 'src/lib/command-echo'
import { StructuredRefusalError } from 'src/lib/errors/structured-refusal-error'
import { resolveGitFlow, resolveIntegrationBranch } from 'src/lib/git-flow'
import { assertManagementContext } from 'src/lib/git-guard'
import { getInfraKitConfig } from 'src/lib/infra-kit-config'
import { jsonOutput } from 'src/lib/json-output'
import { pickReleaseBranches } from 'src/lib/prompts/release-picker'

import { worktreesAdd } from '../worktrees-add'

/**
 * `worktrees add` opens EXISTING feature branches only: a bare `--feature` lists them (a picker on a
 * TTY, `argument_required` with choices for an agent), and a name with no branch refuses the whole run.
 * The fake git answers from a set of local refs, origin refs and upstreams.
 *
 * @example
 * await worktreesAdd({ confirmedCommand: true, feature: '' }) // → picker of openable branches
 */

vi.mock('src/lib/git-flow', async (importOriginal) => {
  return {
    ...(await importOriginal<typeof import('src/lib/git-flow')>()),
    resolveGitFlow: vi.fn(),
    resolveIntegrationBranch: vi.fn(),
  }
})

const git = vi.hoisted(() => {
  return {
    commands: [] as string[],
    /** branch → ISO commit date */
    local: new Map<string, string>(),
    remote: new Map<string, string>(),
    upstreams: new Map<string, string>(),
    offline: false,
  }
})

const LIST_ROWS = /^git for-each-ref --format=%\(refname\)%09%\(committerdate:iso-strict\) /
const UPSTREAM = /^git for-each-ref --format=%\(upstream:short\) refs\/heads\/(\S+)$/
const SHOW_REF = /^git show-ref --verify --quiet refs\/heads\/(\S+)$/
const FETCH_ONE = /^git fetch origin (\S+)$/

const rows = (): string => {
  return [
    ...[...git.local].map(([branch, date]) => {
      return `refs/heads/${branch}\t${date}`
    }),
    ...[...git.remote].map(([branch, date]) => {
      return `refs/remotes/origin/${branch}\t${date}`
    }),
  ].join('\n')
}

const answer = (command: string): FakeCommandResult => {
  if (command === 'git fetch origin') return { exitCode: git.offline ? 128 : 0 }
  if (LIST_ROWS.test(command)) return { stdout: rows() }

  const upstreamOf = UPSTREAM.exec(command)?.[1]

  if (upstreamOf) return { stdout: git.upstreams.get(upstreamOf) ?? '' }

  const showRef = SHOW_REF.exec(command)?.[1]

  if (showRef) return { exitCode: git.local.has(showRef) ? 0 : 1 }

  const fetched = FETCH_ONE.exec(command)?.[1]

  if (fetched) return { exitCode: !git.offline && git.remote.has(fetched) ? 0 : 1 }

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

vi.mock('@inquirer/input', () => {
  return { default: vi.fn() }
})

vi.mock('src/lib/prompts/release-picker', () => {
  return { pickReleaseBranches: vi.fn() }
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

vi.mock('src/lib/infra-kit-config', async (importOriginal) => {
  return { ...(await importOriginal<typeof import('src/lib/infra-kit-config')>()), getInfraKitConfig: vi.fn() }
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

const ROOT = '/workspace/app'

const PATH_OF = (branch: string): string => {
  return `${ROOT}-worktrees/${branch}`
}

const gitAdds = (): string[] => {
  return git.commands.filter((command) => {
    return command.startsWith('git worktree add')
  })
}

const refusalOf = async (run: Promise<unknown>): Promise<StructuredRefusalError> => {
  const error = await run.catch((e: unknown) => {
    return e
  })

  expect(error).toBeInstanceOf(StructuredRefusalError)

  return error as StructuredRefusalError
}

/** No follow-up prompts: neither GitHub Desktop nor Orca. */
const OPEN = { confirmedCommand: true, githubDesktop: false, orca: false }

beforeEach(() => {
  vi.clearAllMocks()
  git.commands.length = 0
  git.local.clear()
  git.remote.clear()
  git.upstreams.clear()
  git.offline = false
  commandEcho.reset()
  vi.spyOn(commandEcho, 'print').mockImplementation(() => {})
  agentMode.source = 'flag'

  vi.mocked(assertManagementContext).mockResolvedValue(undefined)
  vi.mocked(getCurrentWorktrees).mockResolvedValue([])
  vi.mocked(getProjectRoot).mockResolvedValue(ROOT)
  vi.mocked(getMainRepoRoot).mockResolvedValue(ROOT)
  vi.mocked(getInfraKitConfig).mockResolvedValue({ envManagement: { provider: 'doppler', config: { name: 'test' } } })
})

afterEach(() => {
  agentMode.source = null
  jsonOutput.enabled = false
})

describe('worktrees add — bare --feature', () => {
  it('tTY feature path shows a picker, never a free-text prompt', async () => {
    agentMode.source = null
    git.local.set('feature/a', '2026-12-01T00:00:00Z')
    git.remote.set('feature/b', '2026-12-05T00:00:00Z')
    vi.mocked(pickReleaseBranches).mockResolvedValue(['feature/b'])

    const result = await worktreesAdd({ ...OPEN, feature: '' })

    const items = vi.mocked(pickReleaseBranches).mock.calls[0]?.[0] ?? []

    expect(
      items.map((item) => {
        return item.value
      }),
    ).toEqual(['feature/b', 'feature/a'])

    expect(items[0]?.label).toMatch(/^feature\/b · remote · \S+$/)
    expect(items[1]?.label).toMatch(/^feature\/a · local · \S+$/)
    expect(input).not.toHaveBeenCalled()
    expect(result.structuredContent.createdWorktrees).toEqual(['feature/b'])
  })

  it('excludes branches already in a worktree', async () => {
    agentMode.source = null
    git.local.set('feature/a', '2026-12-01T00:00:00Z')
    git.local.set('feature/open', '2026-12-02T00:00:00Z')

    vi.mocked(getCurrentWorktrees).mockImplementation(async (type) => {
      return type === 'feature' ? ['feature/open'] : []
    })

    vi.mocked(pickReleaseBranches).mockResolvedValue(['feature/a'])

    await worktreesAdd({ ...OPEN, feature: '' })

    expect(
      (vi.mocked(pickReleaseBranches).mock.calls[0]?.[0] ?? []).map((item) => {
        return item.value
      }),
    ).toEqual(['feature/a'])
  })

  it('empty list → exit 0 with the feature create hint, never argument_required', async () => {
    const result = await worktreesAdd({ ...OPEN, feature: '' })

    expect(result.structuredContent).toMatchObject({ kind: 'feature', createdWorktrees: [], count: 0 })
    expect(pickReleaseBranches).not.toHaveBeenCalled()
    expect(gitAdds()).toEqual([])
  })

  it('headless bare --feature → argument_required feature with choices capped at 30, newest first (exit 2)', async () => {
    const days = Array.from({ length: 35 }, (_, index) => {
      return index + 1
    })

    for (const day of days) {
      git.local.set(`feature/f${day}`, new Date(Date.UTC(2026, 9, day)).toISOString())
    }

    const error = await refusalOf(worktreesAdd({ ...OPEN, feature: '' }))

    const choices = error.structuredContent.choices as {
      properties: { feature: { enum: string[]; description?: string } }
    }

    expect(error.exitCode).toBe(2)
    expect(error.structuredContent).toMatchObject({ status: 'argument_required', argument: 'feature' })
    expect(choices.properties.feature.enum).toHaveLength(30)
    expect(choices.properties.feature.enum[0]).toBe('feature/f35')
    expect(choices.properties.feature.description).toBe('newest 30 of 35 openable branches')
    expect(gitAdds()).toEqual([])
  })

  it('register maps a bare --feature (true) to the listing path', async () => {
    git.local.set('feature/a', '2026-12-01T00:00:00Z')

    const run = buildProgram().parseAsync(['node', 'infra-kit', 'worktrees', 'add', '--feature', '--agent', '--json'])
    const error = await refusalOf(run)

    expect(error.structuredContent).toMatchObject({ status: 'argument_required', argument: 'feature' })
  })
})

describe('worktrees add — named feature branches', () => {
  it('opens a local branch while origin is unreachable', async () => {
    git.offline = true
    git.local.set('feature/a', '2026-12-01T00:00:00Z')

    const result = await worktreesAdd({ ...OPEN, feature: 'a' })

    expect(gitAdds()).toEqual([`git worktree add ${PATH_OF('feature/a')} feature/a`])
    expect(result.structuredContent.features).toEqual([{ branch: 'feature/a', base: '', source: 'local' }])
  })

  it("features[].base is the upstream, or '' with none; resolveIntegrationBranch is never called", async () => {
    git.local.set('feature/tracked', '2026-12-01T00:00:00Z')
    git.local.set('feature/untracked', '2026-12-01T00:00:00Z')
    git.upstreams.set('feature/tracked', 'origin/feature/tracked')

    const result = await worktreesAdd({ ...OPEN, feature: 'tracked,untracked' })

    expect(result.structuredContent.features).toEqual([
      { branch: 'feature/tracked', base: 'origin/feature/tracked', source: 'local' },
      { branch: 'feature/untracked', base: '', source: 'local' },
    ])

    expect(resolveIntegrationBranch).not.toHaveBeenCalled()
    expect(resolveGitFlow).not.toHaveBeenCalled()

    expect(
      git.commands.filter((command) => {
        return command.startsWith('git ls-remote')
      }),
    ).toEqual([])
  })

  it('missing name in --feature a,b refuses the whole run before any git worktree add, listing every missing name (exit 2)', async () => {
    git.local.set('feature/a', '2026-12-01T00:00:00Z')

    const error = await refusalOf(worktreesAdd({ ...OPEN, feature: 'a,b,Missing Two' }))

    expect(error.exitCode).toBe(2)

    expect(error.structuredContent).toMatchObject({
      status: 'refused',
      reason: 'feature_branch_missing',
      missing: ['feature/b', 'feature/Missing-Two'],
      create: [
        ['feature', 'create', 'b'],
        ['feature', 'create', 'Missing-Two'],
      ],
    })

    expect(error.message).toContain('infra-kit feature create b')
    expect(gitAdds()).toEqual([])

    expect(
      git.commands.filter((command) => {
        return command.startsWith('git branch')
      }),
    ).toEqual([])
  })

  it('hidden --base → base_moved naming feature create --base (exit 2)', async () => {
    const error = await refusalOf(worktreesAdd({ ...OPEN, feature: 'a', base: 'dev' }))

    expect(error.exitCode).toBe(2)
    expect(error.structuredContent).toMatchObject({ status: 'refused', reason: 'base_moved' })
    expect(error.message).toContain('infra-kit feature create <name> --base <b>')
    expect(git.commands).toEqual([])
  })

  it('keeps --base out of the help text', () => {
    const program = buildProgram()

    const add = program.commands
      .find((command) => {
        return command.name() === 'worktrees'
      })
      ?.commands.find((command) => {
        return command.name() === 'add'
      })

    expect(add?.helpInformation()).not.toContain('--base')
  })

  it('--feature "Checkout V2" opens feature/checkout-v2', async () => {
    git.local.set('feature/checkout-v2', '2026-12-01T00:00:00Z')

    await worktreesAdd({ ...OPEN, feature: 'Checkout V2' })

    expect(gitAdds()).toEqual([`git worktree add ${PATH_OF('feature/checkout-v2')} feature/checkout-v2`])
  })
})
