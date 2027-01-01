import type { Command } from 'commander'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { $, cd } from 'zx'

import { resolveLeaf } from 'src/entry/command-catalog/palette'
import { buildProgram } from 'src/entry/program/program'
import { getMainRepoRoot, getProjectRoot } from 'src/integrations/git'
import type { FakeCommandResult } from 'src/integrations/git/__tests__/zx-command-mock'
import { agentMode } from 'src/lib/agent-mode'
import { commandEcho } from 'src/lib/command-echo'
import { StructuredRefusalError } from 'src/lib/errors/structured-refusal-error'

import { featureCreate } from '../feature-create'

/**
 * `feature create`: every branch state it acts on or refuses, all decided before the confirm, against
 * a mocked `$` that answers from a fake set of local refs, origin refs and upstreams.
 *
 * @example
 * await featureCreate({ confirmedCommand: true, name: 'checkout v2' }) // → feature/checkout-v2, pushed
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
    local: [] as string[],
    remote: [] as string[],
    upstreams: new Map<string, string>(),
    exitCodes: new Map<string, number>(),
    real: false,
  }
})

const answer = (command: string): FakeCommandResult => {
  if (command === 'git ls-remote --heads origin') {
    return {
      stdout: git.remote
        .map((branch) => {
          return `0000\trefs/heads/${branch}`
        })
        .join('\n'),
    }
  }

  if (command === 'git for-each-ref --format=%(refname) refs/heads/feature/') {
    return {
      stdout: git.local
        .map((branch) => {
          return `refs/heads/${branch}`
        })
        .join('\n'),
    }
  }

  const upstream = /^git for-each-ref --format=%\(upstream:short\) refs\/heads\/(.+)$/.exec(command)

  if (upstream?.[1]) return { stdout: git.upstreams.get(upstream[1]) ?? '' }

  return { exitCode: git.exitCodes.get(command) ?? 0 }
}

vi.mock('zx', async (importOriginal) => {
  const actual = await importOriginal<typeof import('zx')>()
  const { zxCommandMock } = await import('src/integrations/git/__tests__/zx-command-mock')

  const fake = zxCommandMock((command) => {
    git.commands.push(command)

    return answer(command)
  })

  // `git.real` hands every call to real zx, for the one case that runs real git.
  const $ = new Proxy(actual.$, {
    apply: (target, thisArg, args: unknown[]) => {
      return Reflect.apply(git.real ? target : fake, thisArg, args)
    },
  })

  return { ...actual, $ }
})

vi.mock('src/integrations/git', async (importOriginal) => {
  return {
    ...(await importOriginal<typeof import('src/integrations/git')>()),
    getProjectRoot: vi.fn(),
    getMainRepoRoot: vi.fn(),
  }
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

const MAIN = '/repos/app'
const BRANCH = 'feature/checkout-v2'

const writes = (): string[] => {
  return git.commands.filter((command) => {
    return command.startsWith('git branch') || command.startsWith('git push') || command.includes('switch')
  })
}

const refusalOf = async (run: Promise<unknown>): Promise<StructuredRefusalError> => {
  const error = await run.catch((e: unknown) => {
    return e
  })

  expect(error).toBeInstanceOf(StructuredRefusalError)

  return error as StructuredRefusalError
}

beforeEach(() => {
  vi.clearAllMocks()
  git.commands.length = 0
  git.local = []
  git.remote = []
  git.upstreams.clear()
  git.exitCodes.clear()
  git.real = false
  commandEcho.reset()
  vi.spyOn(commandEcho, 'print').mockImplementation(() => {})
  agentMode.source = 'flag'
  vi.mocked(getProjectRoot).mockResolvedValue(MAIN)
  vi.mocked(getMainRepoRoot).mockResolvedValue(MAIN)
})

afterEach(() => {
  agentMode.source = null
})

describe('feature create — acting states', () => {
  it('s1 creates a local --no-track branch from origin/<base> and pushes it with -u by default', async () => {
    const result = await featureCreate({ confirmedCommand: true, name: 'Checkout V2' })

    expect(writes()).toEqual([`git branch --no-track ${BRANCH} origin/dev`, `git push -u origin ${BRANCH}`])

    expect(result.structuredContent).toEqual({
      branch: BRANCH,
      base: 'dev',
      state: 'new',
      pushed: true,
      next: ['worktrees', 'add', '--feature', BRANCH],
    })
  })

  it('s1 + --no-push creates it local-only', async () => {
    const result = await featureCreate({ confirmedCommand: true, name: 'checkout v2', push: false })

    expect(writes()).toEqual([`git branch --no-track ${BRANCH} origin/dev`])
    expect(result.structuredContent).toMatchObject({ state: 'new', pushed: false })
  })

  it('s1 cuts from a release branch when --base names one', async () => {
    await featureCreate({ confirmedCommand: true, name: 'checkout v2', base: '1.4.0' })

    expect(git.commands).toContain('git fetch origin release/v1.4.0')
    expect(writes()[0]).toBe(`git branch --no-track ${BRANCH} origin/release/v1.4.0`)
  })

  it('s2 (default) pushes only', async () => {
    git.local = [BRANCH]

    const result = await featureCreate({ confirmedCommand: true, name: 'checkout v2' })

    expect(writes()).toEqual([`git push -u origin ${BRANCH}`])
    expect(result.structuredContent).toMatchObject({ state: 'exists_local', base: '', pushed: true })
  })

  it('keeps an upper-case ticket key and upper-cases --ticket', async () => {
    const typed = await featureCreate({ confirmedCommand: true, name: 'ABC-123 checkout v2' })
    const flagged = await featureCreate({ confirmedCommand: true, name: 'checkout v2', ticket: 'abc-9' })

    expect(typed.structuredContent.branch).toBe('feature/ABC-123-checkout-v2')
    expect(flagged.structuredContent.branch).toBe('feature/ABC-9-checkout-v2')
  })
})

describe('feature create — refusals (exit 2, nothing written)', () => {
  it.each([
    [
      'S2 + --no-push refuses exists_local, naming worktrees add',
      () => {
        git.local = [BRANCH]
      },
      { push: false },
      'exists_local',
      /infra-kit worktrees add --feature feature\/checkout-v2/,
    ],
    [
      'S3 refuses a branch with a live upstream',
      () => {
        git.local = [BRANCH]
        git.remote = [BRANCH]
        git.upstreams.set(BRANCH, `origin/${BRANCH}`)
      },
      {},
      'exists_published',
      /tracks origin\/feature\/checkout-v2/,
    ],
    [
      'S3-gone refuses with reason upstream_gone',
      () => {
        git.local = [BRANCH]
        git.upstreams.set(BRANCH, `origin/${BRANCH}`)
      },
      {},
      'upstream_gone',
      /its remote origin\/feature\/checkout-v2 is gone/,
    ],
    [
      'S4 refuses a remote-only branch, naming worktrees add',
      () => {
        git.remote = [BRANCH]
      },
      {},
      'exists_remote',
      /infra-kit worktrees add --feature feature\/checkout-v2/,
    ],
    [
      'S5 refuses a local+remote diverged name',
      () => {
        git.local = [BRANCH]
        git.remote = [BRANCH]
      },
      {},
      'diverged',
      /origin\/feature\/checkout-v2 also exists/,
    ],
  ])('%s', async (_name, arrange, extra, reason, message) => {
    arrange()

    const error = await refusalOf(featureCreate({ confirmedCommand: true, name: 'checkout v2', ...extra }))

    expect(error.exitCode).toBe(2)
    expect(error.structuredContent).toMatchObject({ status: 'refused', reason, branch: BRANCH })
    expect(error.message).toMatch(message)
    expect(writes()).toEqual([])
  })

  it('refuses a case collision with an existing ref, naming both refs', async () => {
    git.local = ['feature/ABC-12-case']
    git.remote = ['feature/Abc-12-Case']

    const error = await refusalOf(featureCreate({ confirmedCommand: true, name: 'abc-12 case' }))

    expect(error.exitCode).toBe(2)

    expect(error.structuredContent).toMatchObject({
      status: 'refused',
      reason: 'case_collision',
      conflicts: ['feature/ABC-12-case', 'origin/feature/Abc-12-Case'],
    })

    expect(writes()).toEqual([])
  })

  it('previews and writes nothing without --yes, saying it will push or stay local', async () => {
    const pushed = await refusalOf(featureCreate({ confirmedCommand: false, name: 'checkout v2' }))
    const local = await refusalOf(featureCreate({ confirmedCommand: false, name: 'checkout v2', push: false }))

    expect(pushed.exitCode).toBe(2)
    expect(pushed.structuredContent.status).toBe('confirmation_required')

    expect(pushed.structuredContent.message).toContain(
      `${BRANCH}: new branch from origin/dev, then pushed to origin (git push -u origin ${BRANCH})`,
    )

    expect(local.structuredContent.message).toContain(`${BRANCH}: new branch from origin/dev, local only (--no-push)`)
    expect(writes()).toEqual([])
  })

  it('previews an S2 run as push-only', async () => {
    git.local = [BRANCH]

    const error = await refusalOf(featureCreate({ confirmedCommand: false, name: 'checkout v2' }))

    expect(error.structuredContent.message).toContain(`${BRANCH}: existing local branch, will be pushed to origin`)
    expect(error.structuredContent.message).not.toContain('--base ignored')
  })

  it('says --base is ignored when the branch already exists locally', async () => {
    git.local = [BRANCH]

    const error = await refusalOf(featureCreate({ confirmedCommand: false, name: 'checkout v2', base: 'main' }))

    expect(error.structuredContent.message).toContain('(--base ignored: the branch already exists)')
  })

  it('agent run without a name → argument_required name', async () => {
    const error = await refusalOf(featureCreate({ confirmedCommand: true }))

    expect(error.exitCode).toBe(2)
    expect(error.structuredContent).toMatchObject({ status: 'argument_required', argument: 'name' })
    expect(git.commands).toEqual([])
  })

  it('stops before git when the base does not exist on origin', async () => {
    git.exitCodes.set('git fetch origin release/v9.9.9', 1)

    await expect(featureCreate({ confirmedCommand: true, name: 'checkout v2', base: '9.9.9' })).rejects.toThrow(
      /origin\/release\/v9\.9\.9 not found/,
    )

    expect(writes()).toEqual([])
  })
})

describe('feature create — next', () => {
  it('never runs git switch', async () => {
    await featureCreate({ confirmedCommand: true, name: 'checkout v2' })
    git.local = [BRANCH]
    await featureCreate({ confirmedCommand: true, name: 'other' })

    expect(
      git.commands.filter((command) => {
        return /^git (?:switch|checkout)\b/.test(command)
      }),
    ).toEqual([])
  })

  it('returns next = worktrees add --feature <branch>', async () => {
    const result = await featureCreate({ confirmedCommand: true, name: 'checkout v2' })

    expect(result.structuredContent.next).toEqual(['worktrees', 'add', '--feature', BRANCH])
  })

  it('from a linked worktree, next starts with -C <main checkout>', async () => {
    vi.mocked(getProjectRoot).mockResolvedValue(`${MAIN}-worktrees/feature/other`)

    const result = await featureCreate({ confirmedCommand: true, name: 'checkout v2' })

    expect(result.structuredContent.next).toEqual(['-C', MAIN, 'worktrees', 'add', '--feature', BRANCH])
  })

  describe('both next forms parse to the worktrees add leaf', () => {
    let originalCwd: string
    let tmp: string

    beforeEach(() => {
      originalCwd = process.cwd()
      tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'feature-create-next-')))
    })

    afterEach(() => {
      cd(originalCwd)
      fs.rmSync(tmp, { recursive: true, force: true })
    })

    it.each([
      ['from the main checkout', false],
      ['from a linked worktree', true],
    ])('%s', async (_name, linked) => {
      if (linked) vi.mocked(getProjectRoot).mockResolvedValue(`${tmp}-worktrees/feature/other`)
      vi.mocked(getMainRepoRoot).mockResolvedValue(linked ? tmp : MAIN)

      const { next } = (await featureCreate({ confirmedCommand: true, name: 'checkout v2' })).structuredContent

      const program = buildProgram()
      const leaf = resolveLeaf(program.commands, ['worktrees', 'add'])!
      let reached: { feature?: string; path: string } | null = null

      leaf.action((options: { feature?: string }, command: Command) => {
        reached = { feature: options.feature, path: `${command.parent?.name()} ${command.name()}` }
      })

      await program.parseAsync(['node', 'infra-kit', ...next])

      expect(reached).toEqual({ feature: BRANCH, path: 'worktrees add' })
    })
  })
})

// The injected `$` above cannot prove git accepts these argv; this case runs real git end to end.
describe('feature create against real git', () => {
  let tmp: string

  afterEach(() => {
    $.cwd = undefined
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it('creates, pushes with an upstream, then refuses the re-run as exists_published', async () => {
    git.real = true
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'feature-create-real-')))

    const origin = path.join(tmp, 'origin.git')
    const clone = path.join(tmp, 'clone')
    const inTmp = $({ cwd: tmp, quiet: true })
    const inClone = $({ cwd: clone, quiet: true })

    await inTmp`git init -q --bare -b main ${origin}`
    await inTmp`git clone -q ${origin} ${clone}`
    await inClone`git -c user.email=t@t -c user.name=t commit -q --allow-empty -m init`
    await inClone`git push -q origin HEAD:main HEAD:dev`
    $.cwd = clone
    vi.mocked(getProjectRoot).mockResolvedValue(clone)
    vi.mocked(getMainRepoRoot).mockResolvedValue(clone)

    const result = await featureCreate({ confirmedCommand: true, name: 'ABC-12 real case' })
    const branch = 'feature/ABC-12-real-case'

    expect(result.structuredContent).toMatchObject({ branch, base: 'dev', state: 'new', pushed: true })
    expect((await inClone`git rev-parse --abbrev-ref ${branch}@{upstream}`).stdout.trim()).toBe(`origin/${branch}`)
    expect((await inClone`git ls-remote --heads origin ${branch}`).stdout).toContain(`refs/heads/${branch}`)
    expect((await inClone`git branch --show-current`).stdout.trim()).not.toBe(branch)

    const again = await refusalOf(featureCreate({ confirmedCommand: true, name: 'ABC-12 real case' }))

    expect(again.structuredContent).toMatchObject({ reason: 'exists_published' })
  })
})
