import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { $ } from 'zx'

import { getReleasePRsWithInfo } from 'src/integrations/gh'
import { getMainRepoRoot } from 'src/integrations/git'
import { agentMode } from 'src/lib/agent-mode'
import { confirmOrExit } from 'src/lib/command-echo'
import { StructuredRefusalError } from 'src/lib/errors/structured-refusal-error'
import { assertRepoWithOrigin } from 'src/lib/git-guard'
import { jsonOutput } from 'src/lib/json-output'
import { logger } from 'src/lib/logger'
import { readHolds } from 'src/lib/merge-dev-records'
import { setParsedArgv } from 'src/lib/parsed-argv'

import { ghMergeDev } from '../gh-merge-dev'
import { commitMerge, handOffBranches } from '../resolution'

/**
 * @fileoverview
 *
 * The `--keep-conflicts` / `--continue` / `--abort` hand-off against real repositories with a bare
 * origin. Only the PR listing (network) and the repo-root lookup are mocked; every merge, scope
 * check, commit, hook, pnpm run and push is real — an injected executor would hide exactly the
 * git behaviour these checks depend on.
 */

// Each test drives ~130 real git spawns through the code under test (counted with a PATH shim on the AC 13
// test, 2026-11-03) — that is the product's own work, not fixture cost. Measured per test: max 2.2s
// alone, 2.5s inside a full cli run, and past the 5s default whenever other packages' qa (or another
// session's) shares the machine, which reddened every full qa on 2026-09-27, 10-13 and 11-03. A 15s
// override here then timed out five tests at load 48 (2026-12-07), so the file takes the suite-wide
// 30s `testTimeout` from vitest.config.ts: room for contention, still a hang detector.

vi.mock('src/integrations/gh', () => {
  return { getReleasePRsWithInfo: vi.fn() }
})

vi.mock('src/lib/git-guard', () => {
  return { assertRepoWithOrigin: vi.fn(), assertManagementContext: vi.fn() }
})

vi.mock('src/integrations/git', async (importOriginal) => {
  const actual = await importOriginal<typeof import('src/integrations/git')>()

  return { ...actual, getMainRepoRoot: vi.fn() }
})

vi.mock('src/lib/command-echo', async (importOriginal) => {
  const actual = await importOriginal<typeof import('src/lib/command-echo')>()

  return { ...actual, confirmOrExit: vi.fn(actual.confirmOrExit) }
})

vi.mock('src/lib/logger', () => {
  return { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }
})

const EMPTY_LOCKFILE = `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false

importers:

  .: {}
`

type Edit = (repo: string) => Promise<void>

interface FixtureSpec {
  base: Record<string, string>
  releases: Record<string, Edit>
  dev: Edit
  /** Runs on dev before the first commit, e.g. to generate a lockfile. */
  prepareBase?: Edit
}

interface Fixture {
  root: string
  origin: string
  repo: string
  releases: string[]
}

const tmpRoots: string[] = []

const git = async (cwd: string, ...args: string[]): Promise<string> => {
  return (await $({ cwd, quiet: true })`git ${args}`).stdout.trim()
}

const write = async (dir: string, file: string, content: string): Promise<void> => {
  await fs.mkdir(path.dirname(path.join(dir, file)), { recursive: true })
  await fs.writeFile(path.join(dir, file), content)
}

const exists = async (file: string): Promise<boolean> => {
  return fs.stat(file).then(
    () => {
      return true
    },
    () => {
      return false
    },
  )
}

const makeFixture = async (spec: FixtureSpec): Promise<Fixture> => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ik-res-'))

  tmpRoots.push(root)

  const origin = path.join(root, 'origin.git')
  const repo = path.join(root, 'work')

  await $({ quiet: true })`git init -q --bare ${origin}`
  await $({ quiet: true })`git clone -q ${origin} ${repo}`
  await git(repo, 'config', 'user.email', 'test@example.com')
  await git(repo, 'config', 'user.name', 'Test')
  await git(repo, 'config', 'commit.gpgsign', 'false')

  // Detached auto-maintenance creates and deletes `objects/maintenance.lock` while `copyFixture`
  // walks the tree, and `fs.cp` then fails with ENOENT on it. The copies inherit this config.
  for (const dir of [repo, origin]) {
    await git(dir, 'config', 'maintenance.auto', 'false')
    await git(dir, 'config', 'gc.auto', '0')
  }

  for (const [file, content] of Object.entries(spec.base)) {
    await write(repo, file, content)
  }

  await spec.prepareBase?.(repo)
  await git(repo, 'add', '-A')
  await git(repo, 'commit', '-qm', 'base')
  await git(repo, 'branch', '-M', 'dev')
  await git(repo, 'push', '-q', '-u', 'origin', 'dev')

  for (const [branch, edit] of Object.entries(spec.releases)) {
    await git(repo, 'switch', '-q', 'dev')
    await git(repo, 'switch', '-qc', branch)
    await edit(repo)
    await git(repo, 'add', '-A')
    await git(repo, 'commit', '-qm', branch)
    await git(repo, 'push', '-q', '-u', 'origin', branch)
  }

  await git(repo, 'switch', '-q', 'dev')
  await spec.dev(repo)
  await git(repo, 'add', '-A')
  await git(repo, 'commit', '-qm', 'dev work')
  await git(repo, 'push', '-q', 'origin', 'dev')
  await git(repo, 'fetch', '-q', 'origin')

  const releases = Object.keys(spec.releases)

  wireMocks(repo, releases)

  return { root, origin, repo, releases }
}

/** Point the repo-root lookup and the PR listing at `repo` — per test, since `beforeEach` clears mocks. */
const wireMocks = (repo: string, releases: string[]): void => {
  vi.mocked(getMainRepoRoot).mockResolvedValue(repo)

  vi.mocked(getReleasePRsWithInfo).mockResolvedValue(
    releases.map((branch, index) => {
      return {
        branch,
        number: index + 1,
        title: `Release ${branch.slice('release/'.length)}`,
        createdAt: `2024-01-0${index + 1}T00:00:00Z`,
        baseRefName: 'dev',
        type: 'regular' as const,
        titleMismatch: false,
        dualBase: false,
      }
    }),
  )
}

/**
 * A private copy of `template`: the whole root (bare origin + clone) copied, and the clone's origin
 * re-pointed at the copy's. One `git config` instead of the ~25 spawns a fresh fixture costs.
 */
const copyFixture = async (template: Fixture): Promise<Fixture> => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ik-res-'))

  tmpRoots.push(root)
  await fs.cp(template.root, root, { recursive: true })

  const origin = path.join(root, 'origin.git')
  const repo = path.join(root, 'work')

  await git(repo, 'config', 'remote.origin.url', origin)
  wireMocks(repo, template.releases)

  return { root, origin, repo, releases: template.releases }
}

const conflictOn = (content: string): Edit => {
  return async (repo) => {
    await write(repo, 'conflict.txt', `line1\n${content}\nline3\n`)
  }
}

/**
 * Built once, in `beforeAll` (below), so no test pays for it; tests only ever get copies. Most of the
 * file uses this history, and building it fresh was ~25 git spawns per test on top of the ~130 the
 * code under test makes — measured 2026-11-03: the file alone went from 81.6s to 60.1s summed test time.
 */
let codeConflictTemplate: Fixture

/** `release/v1.0.0` and `release/v1.1.0` conflict with dev on `conflict.txt`; `release/v1.2.0` merges clean. */
const codeConflictFixture = (): Promise<Fixture> => {
  return copyFixture(codeConflictTemplate)
}

const buildCodeConflictFixture = (): Promise<Fixture> => {
  return makeFixture({
    base: {
      'package.json': '{"name":"fx","private":true}\n',
      'pnpm-lock.yaml': EMPTY_LOCKFILE,
      '.gitignore': 'node_modules\n*.log\n',
      'base.txt': 'base\n',
      'conflict.txt': 'line1\nshared\nline3\n',
    },
    releases: {
      'release/v1.0.0': conflictOn('from release 1.0'),
      'release/v1.1.0': conflictOn('from release 1.1'),
      'release/v1.2.0': async (repo) => {
        await write(repo, 'release-1-2.txt', 'clean\n')
      },
    },
    dev: async (repo) => {
      await conflictOn('from dev')(repo)
      await write(repo, 'from-dev.txt', 'dev work\n')
    },
  })
}

const handOff = async () => {
  return (await ghMergeDev({ all: true, keepConflicts: true, confirmedCommand: true })).structuredContent
}

const worktreeOf = (repo: string, branch: string): string => {
  return path.join(`${repo}-worktrees`, 'merge-dev', branch.replace(/[^\w-]+/g, '-'))
}

const statePathOf = (repo: string, branch: string): string => {
  return path.join(repo, '.git', 'infra-kit', 'merge-dev-resolutions', `${branch.replace(/[^\w-]+/g, '-')}.json`)
}

const resolve = async (repo: string, branch: string, content = 'resolved'): Promise<void> => {
  await write(worktreeOf(repo, branch), 'conflict.txt', `line1\n${content}\nline3\n`)
}

/** The `--tree` value the last preview's `rerun` carried — what the human approved. */
let approvedTree: string | undefined

/** The unconfirmed `--continue` run an agent makes: it always stops with a structured refusal. */
const preview = async (versions: string | undefined, extra: { verify?: string; all?: boolean } = {}) => {
  agentMode.source = 'env'

  const error = await ghMergeDev({ continue: true, versions, ...extra, confirmedCommand: false }).catch(
    (e: unknown) => {
      return e
    },
  )

  expect(error).toBeInstanceOf(StructuredRefusalError)

  const content = (error as StructuredRefusalError).structuredContent as {
    status: string
    message?: string
    rerun?: string[]
    plan: { branches: Record<string, unknown>[] }
  }

  const treeAt = content.rerun?.indexOf('--tree') ?? -1

  if (treeAt >= 0) approvedTree = content.rerun?.[treeAt + 1]

  return { ...content, row: content.plan.branches[0] as Record<string, any> }
}

/** The confirming run, bound to the last preview's approved trees unless `tree` says otherwise. */
const confirmContinue = async (
  versions: string | undefined,
  extra: { verify?: string; all?: boolean; tree?: string } = {},
) => {
  return (await ghMergeDev({ continue: true, versions, tree: approvedTree, ...extra, confirmedCommand: true }))
    .structuredContent
}

const originSha = async (repo: string, branch: string): Promise<string> => {
  return (await git(repo, 'ls-remote', '--heads', 'origin', branch)).split(/\s+/)[0] ?? ''
}

const hasRegistration = async (repo: string, worktreePath: string): Promise<boolean> => {
  return (await git(repo, 'worktree', 'list', '--porcelain')).includes(path.basename(worktreePath))
}

const installHook = async (dir: string, name: string, body: string): Promise<void> => {
  const file = path.join(dir, 'hooks', name)

  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 })
}

let sessionSeq = 0

beforeAll(async () => {
  codeConflictTemplate = await buildCodeConflictFixture()
})

beforeEach(() => {
  vi.clearAllMocks()
  sessionSeq += 1
  approvedTree = undefined
  process.env.INFRA_KIT_SESSION = `res${process.pid}x${sessionSeq}`
  vi.mocked(assertRepoWithOrigin).mockResolvedValue(undefined)
})

afterEach(() => {
  agentMode.source = null
  jsonOutput.enabled = false
})

afterAll(async () => {
  await Promise.all(
    tmpRoots.flatMap((root) => {
      return [
        fs.rm(root, { recursive: true, force: true }),
        fs.rm(`${path.join(root, 'work')}-worktrees`, { recursive: true, force: true }),
      ]
    }),
  )
})

describe('--keep-conflicts hand-off (AC 2)', () => {
  it('pushes the clean branch, leaves each conflict mid-merge with a state file, and refuses a second hand-off', async () => {
    const { repo } = await codeConflictFixture()
    const baseSha = await git(repo, 'rev-parse', 'origin/release/v1.0.0')
    const devSha = await git(repo, 'rev-parse', 'origin/dev')

    const result = await handOff()

    // Exit 1 by design: the hand-off is not a finished run.
    expect(result.failedMerges).toBe(2)

    expect(
      await git(repo, 'merge-base', '--is-ancestor', devSha, 'origin/release/v1.2.0').then(() => {
        return true
      }),
    ).toBe(true)

    const entry = result.results.find((candidate) => {
      return candidate.branch === 'release/v1.0.0'
    })

    expect(entry?.resolution).toMatchObject({ state: 'needs-agent', baseSha, devSha, conflictPaths: ['conflict.txt'] })

    const wt = worktreeOf(repo, 'release/v1.0.0')

    expect(await git(wt, 'rev-parse', 'HEAD')).toBe(baseSha)
    expect(await git(wt, 'rev-parse', 'MERGE_HEAD')).toBe(devSha)

    const state = JSON.parse(await fs.readFile(statePathOf(repo, 'release/v1.0.0'), 'utf8'))

    expect(state.autoMergeTree).toMatch(/^[0-9a-f]{40}$/)

    await resolve(repo, 'release/v1.0.0', 'work in progress')

    const again = await handOff()

    const second = again.results.find((candidate) => {
      return candidate.branch === 'release/v1.0.0'
    })

    expect(second?.resolution?.state).toBe('exists')
    expect(second?.reason).toMatch(/^resolution-exists/)
    expect(await fs.readFile(path.join(wt, 'conflict.txt'), 'utf8')).toBe('line1\nwork in progress\nline3\n')
    expect(await git(wt, 'rev-parse', 'MERGE_HEAD')).toBe(devSha)
  })
})

describe('a hand-off never removes what another run made', () => {
  const BRANCH = 'release/v1.0.0'

  const rowOf = (result: Awaited<ReturnType<typeof handOff>>) => {
    return result.results.find((row) => {
      return row.branch === BRANCH
    })
  }

  it('leaves a worktree that has no state file yet', async () => {
    const { repo } = await codeConflictFixture()
    const wt = worktreeOf(repo, BRANCH)

    await git(repo, 'worktree', 'add', '-q', '--detach', wt, `origin/${BRANCH}`)
    await write(wt, 'conflict.txt', 'work in progress\n')

    const row = rowOf(await handOff())

    expect(row).toMatchObject({ status: 'conflict', reason: expect.stringContaining('left as it is') })
    expect(row).not.toHaveProperty('resolution')
    expect(await fs.readFile(path.join(wt, 'conflict.txt'), 'utf8')).toBe('work in progress\n')
  })

  it('removes its own when git fails or is killed in the middle of the checkout', async () => {
    const { repo } = await codeConflictFixture()

    await installHook(path.join(repo, '.git'), 'post-checkout', 'case "$PWD" in *release-v1-0-0) exit 1;; esac')

    expect(rowOf(await handOff())).not.toHaveProperty('resolution')
    expect(await exists(worktreeOf(repo, BRANCH))).toBe(false)
    expect(await hasRegistration(repo, worktreeOf(repo, BRANCH))).toBe(false)

    await fs.rm(path.join(repo, '.git', 'hooks', 'post-checkout'))

    expect(rowOf(await handOff())).toMatchObject({ resolution: { state: 'needs-agent' } })
  })

  it('a broken state file stops only its own branch in a --continue that names another', async () => {
    const { repo } = await codeConflictFixture()

    await handOff()
    await resolve(repo, 'release/v1.1.0')
    await fs.writeFile(statePathOf(repo, BRANCH), '{"branch":')

    expect((await preview('1.1.0')).row.blocked).toBeUndefined()
    await expect(preview('1.0.0')).rejects.toThrow()
  })

  it('leaves the worktree of a hand-off whose state file is broken, and still pushes the clean branch', async () => {
    const { repo } = await codeConflictFixture()

    await handOff()
    await resolve(repo, BRANCH, 'work in progress')
    await fs.writeFile(statePathOf(repo, BRANCH), '{"branch":')

    const row = rowOf(await handOff())

    expect(row?.reason).toContain(statePathOf(repo, BRANCH))
    expect(await fs.readFile(path.join(worktreeOf(repo, BRANCH), 'conflict.txt'), 'utf8')).toContain('work in progress')
  })
})

describe('--continue (AC 3–13)', () => {
  it('commits the previewed tree with parents (baseSha, devSha), pushes it and cleans up (AC 13)', async () => {
    const { repo } = await codeConflictFixture()

    await handOff()

    const baseSha = await git(repo, 'rev-parse', 'origin/release/v1.0.0')
    const devSha = await git(repo, 'rev-parse', 'origin/dev')

    await resolve(repo, 'release/v1.0.0')

    const { status, row } = await preview('1.0.0')

    expect(status).toBe('confirmation_required')

    expect(row).toMatchObject({
      branch: 'release/v1.0.0',
      baseSha,
      devSha,
      conflictPaths: ['conflict.txt'],
      lockfileMerged: false,
      verify: { ok: true },
    })

    expect(row.blocked).toBeUndefined()
    expect(row.treeSha).toMatch(/^[0-9a-f]{40}$/)
    expect(row.diffStat).toContain('conflict.txt')
    expect(row.resolutionDiff).toContain('+resolved')

    const result = await confirmContinue('1.0.0')

    expect(result.results).toMatchObject([{ branch: 'release/v1.0.0', status: 'merged', pushed: true }])
    expect(result.failedMerges).toBe(0)

    const pushed = await originSha(repo, 'release/v1.0.0')

    expect(await git(repo, 'rev-list', '--parents', '-n', '1', pushed)).toBe(`${pushed} ${baseSha} ${devSha}`)
    expect(await git(repo, 'rev-parse', `${pushed}^{tree}`)).toBe(row.treeSha)

    const wt = worktreeOf(repo, 'release/v1.0.0')

    expect(await exists(wt)).toBe(false)
    expect(await hasRegistration(repo, wt)).toBe(false)
    expect(await exists(statePathOf(repo, 'release/v1.0.0'))).toBe(false)
  })

  it('--abort removes the worktree, its registration and its state (AC 13)', async () => {
    const { repo } = await codeConflictFixture()

    await handOff()

    const wt = worktreeOf(repo, 'release/v1.1.0')
    const result = await ghMergeDev({ abort: true, versions: '1.1.0', confirmedCommand: true })

    expect(result.structuredContent.results).toMatchObject([{ branch: 'release/v1.1.0', status: 'aborted' }])
    expect(await exists(wt)).toBe(false)
    expect(await hasRegistration(repo, wt)).toBe(false)
    expect(await exists(statePathOf(repo, 'release/v1.1.0'))).toBe(false)
    expect(await exists(worktreeOf(repo, 'release/v1.0.0'))).toBe(true)
  })

  describe('scope (AC 4)', () => {
    const cases: [string, Edit, string][] = [
      [
        'an unstaged edit to a non-conflicted tracked file',
        async (wt) => {
          await write(wt, 'base.txt', 'sneaky\n')
        },
        'base.txt',
      ],
      [
        'an untracked new file',
        async (wt) => {
          await write(wt, 'new.txt', 'new\n')
        },
        'new.txt',
      ],
      [
        'a staged out-of-scope edit',
        async (wt) => {
          await write(wt, 'base.txt', 'sneaky\n')
          await git(wt, 'add', 'base.txt')
        },
        'base.txt',
      ],
      [
        'a new ignored file outside node_modules',
        async (wt) => {
          await write(wt, 'debug.log', 'hidden\n')
        },
        'debug.log',
      ],
      [
        'a self-hiding untracked sub/.gitignore',
        async (wt) => {
          await write(wt, 'sub/.gitignore', '*\n')
          await write(wt, 'sub/payload.txt', 'hidden\n')
        },
        'sub/.gitignore',
      ],
      [
        'an edit hidden with --assume-unchanged',
        async (wt) => {
          await git(wt, 'update-index', '--assume-unchanged', 'base.txt')
          await write(wt, 'base.txt', 'sneaky\n')
        },
        'base.txt',
      ],
      [
        'an edit hidden with --skip-worktree',
        async (wt) => {
          await git(wt, 'update-index', '--skip-worktree', 'base.txt')
          await write(wt, 'base.txt', 'sneaky\n')
        },
        'base.txt',
      ],
      [
        'a staged pnpm-lock.yaml when the lockfile did not conflict',
        async (wt) => {
          await write(wt, 'pnpm-lock.yaml', `${EMPTY_LOCKFILE}\n# hand-made\n`)
          await git(wt, 'add', 'pnpm-lock.yaml')
        },
        'pnpm-lock.yaml',
      ],
    ]

    it.each(cases)('%s is out-of-scope-edit, and nothing is pushed', async (_name, tamper, offender) => {
      const { repo } = await codeConflictFixture()

      await handOff()

      const before = await originSha(repo, 'release/v1.0.0')

      await resolve(repo, 'release/v1.0.0')
      await tamper(worktreeOf(repo, 'release/v1.0.0'))

      const { status, row } = await preview('1.0.0')

      expect(status).toBe('refused')
      expect(row.blocked).toMatchObject({ code: 'out-of-scope-edit' })
      expect(row.blocked.paths).toContain(offender)

      // Again, because the preview puts a lockfile back.
      await tamper(worktreeOf(repo, 'release/v1.0.0'))

      // A tree is named, so the run reaches the scope check instead of stopping at the missing approval.
      const result = await confirmContinue('1.0.0', { tree: `release/v1.0.0=${'a'.repeat(40)}` })

      expect(result.results).toMatchObject([
        { status: 'blocked', pushed: false, blocked: { code: 'out-of-scope-edit' } },
      ])

      expect(await originSha(repo, 'release/v1.0.0')).toBe(before)
    })

    it('a leftover conflict marker is markers-remaining', async () => {
      await codeConflictFixture()

      await handOff()

      const { status, row } = await preview('1.0.0')

      expect(status).toBe('refused')
      expect(row.blocked).toMatchObject({ code: 'markers-remaining', paths: ['conflict.txt'] })
    })
  })

  it('a --verify that rewrites a tracked file is verify-mutated-tree (AC 5)', async () => {
    const { repo } = await codeConflictFixture()

    await handOff()
    await resolve(repo, 'release/v1.0.0')

    const { status, row } = await preview('1.0.0', { verify: 'echo mutated > base.txt' })

    expect(status).toBe('refused')
    expect(row.blocked).toMatchObject({ code: 'verify-mutated-tree' })
    expect(row.blocked.paths).toContain('base.txt')
  })

  it('ignored agent state under .omc/ is not an out-of-scope edit', async () => {
    const { repo } = await codeConflictFixture()

    await handOff()
    await resolve(repo, 'release/v1.0.0')
    await write(worktreeOf(repo, 'release/v1.0.0'), '.omc/state/session.log', 'state\n')
    await write(worktreeOf(repo, 'release/v1.0.0'), 'packages/a/.omc/notes.log', 'state\n')

    expect((await preview('1.0.0')).row.blocked).toBeUndefined()
  })

  it.each([['left unstaged', false] as const, ['staged', true] as const])(
    'a stray lockfile change %s is put back once, when the CLI does not rebuild the lockfile',
    async (_name, isStaged) => {
      const { repo } = await codeConflictFixture()
      const wt = worktreeOf(repo, 'release/v1.0.0')

      await handOff()
      await resolve(repo, 'release/v1.0.0')
      await fs.appendFile(path.join(wt, 'pnpm-lock.yaml'), '\n# stray\n')

      if (isStaged) await git(wt, 'add', 'pnpm-lock.yaml')

      const first = (await preview('1.0.0')).row.blocked

      expect(first).toMatchObject({ code: 'out-of-scope-edit', paths: ['pnpm-lock.yaml'] })
      expect(first.detail).toContain('put back')
      expect((await preview('1.0.0')).row.blocked).toBeUndefined()
    },
  )

  it('ignored build output a --verify creates is not an out-of-scope edit, now or at the next preview', async () => {
    const { repo } = await codeConflictFixture()

    await handOff()
    await resolve(repo, 'release/v1.0.0')

    const verify = 'mkdir -p out && echo built > out/bundle.log'
    const first = await preview('1.0.0', { verify })

    expect(first.row.blocked).toBeUndefined()
    expect(first.row.verify).toMatchObject({ ok: true })

    const second = await preview('1.0.0', { verify })

    expect(second.row.blocked).toBeUndefined()
    expect(second.row.verify).toMatchObject({ ok: true, reused: true })
  })

  it('ignored build output a FAILING --verify creates is not blamed on the resolver at the next preview', async () => {
    const { repo } = await codeConflictFixture()
    const wt = worktreeOf(repo, 'release/v1.0.0')

    await handOff()
    await resolve(repo, 'release/v1.0.0')

    const failed = await preview('1.0.0', { verify: 'mkdir -p out && echo built > out/bundle.log && false' })

    expect(failed.row.blocked).toMatchObject({ code: 'verify-failed' })

    await resolve(repo, 'release/v1.0.0', 'resolved after the failure')
    await write(wt, 'debug.log', 'hidden\n')

    const tampered = await preview('1.0.0', { verify: 'true' })

    expect(tampered.row.blocked).toMatchObject({ code: 'out-of-scope-edit', paths: ['debug.log'] })

    await fs.rm(path.join(wt, 'debug.log'))

    const clean = await preview('1.0.0', { verify: 'true' })

    expect(clean.row.blocked).toBeUndefined()
    expect(clean.row.verify).toMatchObject({ ok: true })
  })

  it('a --verify that hides files behind a new .gitignore is still verify-mutated-tree', async () => {
    const { repo } = await codeConflictFixture()

    await handOff()
    await resolve(repo, 'release/v1.0.0')

    const { status, row } = await preview('1.0.0', {
      verify: "mkdir -p sub && printf '*\\n' > sub/.gitignore && echo hidden > sub/payload.txt",
    })

    expect(status).toBe('refused')
    expect(row.blocked).toMatchObject({ code: 'verify-mutated-tree', paths: ['sub/.gitignore'] })
  })

  it('an edit after a passing preview re-runs verify', async () => {
    const { repo } = await codeConflictFixture()

    await handOff()
    await resolve(repo, 'release/v1.0.0')
    await preview('1.0.0', { verify: 'true' })
    await resolve(repo, 'release/v1.0.0', 'resolved again')

    const { row } = await preview('1.0.0', { verify: 'true' })

    expect(row.verify).toMatchObject({ ok: true })
    expect(row.verify.reused).toBeUndefined()
  })

  describe('content binding (AC 6)', () => {
    it('an edit after the preview is tree-changed, and nothing is pushed', async () => {
      const { repo } = await codeConflictFixture()

      await handOff()
      await resolve(repo, 'release/v1.0.0')
      await preview('1.0.0')

      const before = await originSha(repo, 'release/v1.0.0')

      await resolve(repo, 'release/v1.0.0', 'changed after approval')

      const result = await confirmContinue('1.0.0')

      expect(result.results).toMatchObject([{ status: 'tree-changed', pushed: false }])
      expect(await originSha(repo, 'release/v1.0.0')).toBe(before)
      expect(await git(worktreeOf(repo, 'release/v1.0.0'), 'rev-parse', 'MERGE_HEAD')).toMatch(/^[0-9a-f]{40}$/)
    })

    it('a later preview does not re-bind an earlier approval: rerun A after preview B is tree-changed', async () => {
      const { repo } = await codeConflictFixture()

      await handOff()
      await resolve(repo, 'release/v1.0.0', 'version A')
      await preview('1.0.0')

      const treeA = approvedTree

      await resolve(repo, 'release/v1.0.0', 'version B')
      await preview('1.0.0')

      expect(approvedTree).not.toBe(treeA)

      const before = await originSha(repo, 'release/v1.0.0')
      const result = await confirmContinue('1.0.0', { tree: treeA })

      expect(result.results).toMatchObject([{ status: 'tree-changed', pushed: false }])
      expect(await originSha(repo, 'release/v1.0.0')).toBe(before)
    })

    it('a --yes with no approved tree commits nothing', async () => {
      const { repo } = await codeConflictFixture()

      await handOff()
      await resolve(repo, 'release/v1.0.0')

      const wt = worktreeOf(repo, 'release/v1.0.0')
      const result = await confirmContinue('1.0.0')

      expect(result.results).toMatchObject([{ status: 'tree-changed', pushed: false }])
      expect(result.results[0]?.reason).toMatch(/^not approved: .*release\/v1\.0\.0/)
      expect(await git(wt, 'rev-parse', 'MERGE_HEAD')).toMatch(/^[0-9a-f]{40}$/)
    })

    it('a pre-commit hook that rewrites files is tree-changed, and nothing is pushed', async () => {
      const { repo } = await codeConflictFixture()

      await handOff()
      await installHook(path.join(repo, '.git'), 'pre-commit', 'echo hooked >> conflict.txt && git add conflict.txt')
      await resolve(repo, 'release/v1.0.0')
      await preview('1.0.0')

      const before = await originSha(repo, 'release/v1.0.0')
      const result = await confirmContinue('1.0.0')

      expect(result.results).toMatchObject([{ status: 'tree-changed', pushed: false }])
      expect(result.results[0]?.reason).toContain('--abort')
      expect(await originSha(repo, 'release/v1.0.0')).toBe(before)

      // The unapproved commit stays unpushable, and says why, rather than a bare parents-mismatch.
      const { status, row } = await preview('1.0.0')

      expect(status).toBe('refused')
      expect(row.blocked).toMatchObject({ code: 'tree-changed' })
      expect(row.blocked.detail).toContain('--abort')
    })
  })

  it('a commit hook that needs a TTY is hook-failed after exactly one attempt, and the worktree is kept (AC 7)', async () => {
    const { repo, root } = await codeConflictFixture()
    const log = path.join(root, 'hook.log')

    await handOff()
    // Stands in for gpg pinentry or any prompt: opening the controlling terminal.
    await installHook(path.join(repo, '.git'), 'pre-commit', `echo attempt >> ${log}\nexec < /dev/tty\nread answer`)
    await resolve(repo, 'release/v1.0.0')
    await preview('1.0.0')

    const result = await confirmContinue('1.0.0')

    expect(result.results).toMatchObject([{ status: 'hook-failed', pushed: false }])
    expect((await fs.readFile(log, 'utf8')).trim().split('\n')).toEqual(['attempt'])

    const wt = worktreeOf(repo, 'release/v1.0.0')

    expect(await exists(wt)).toBe(true)
    expect(await git(wt, 'rev-parse', 'MERGE_HEAD')).toMatch(/^[0-9a-f]{40}$/)
    expect(await exists(statePathOf(repo, 'release/v1.0.0'))).toBe(true)
  })

  it('verify runs before git commit, so a hook that needs node_modules passes (AC 8)', async () => {
    const { repo, root } = await codeConflictFixture()
    const log = path.join(root, 'order.log')

    await handOff()

    await installHook(
      path.join(repo, '.git'),
      'pre-commit',
      `test -d node_modules || { echo "no node_modules" >&2; exit 1; }\necho "commit $(node -e 'console.log(Date.now())')" >> ${log}`,
    )

    await resolve(repo, 'release/v1.0.0')

    const verify = `echo "verify $(node -e 'console.log(Date.now())')" >> ${log}`

    await preview('1.0.0', { verify })

    const result = await confirmContinue('1.0.0', { verify })

    expect(result.results).toMatchObject([{ status: 'merged', pushed: true }])

    const entries = (await fs.readFile(log, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => {
        const [kind, at] = line.split(' ')

        return { kind, at: Number(at) }
      })

    expect(
      entries.map((entry) => {
        return entry.kind
      }),
    ).toEqual(['verify', 'commit'])

    expect(entries[0]!.at).toBeLessThanOrEqual(entries[1]!.at)
  })

  describe('recorded dev (AC 9)', () => {
    it('pushes with the recorded devSha when origin/dev advanced after the hand-off', async () => {
      const { repo } = await codeConflictFixture()

      await handOff()

      const devSha = await git(repo, 'rev-parse', 'origin/dev')

      await write(repo, 'later.txt', 'later\n')
      await git(repo, 'add', 'later.txt')
      await git(repo, 'commit', '-qm', 'later dev work')
      await git(repo, 'push', '-q', 'origin', 'dev')
      await resolve(repo, 'release/v1.0.0')
      await preview('1.0.0')

      const result = await confirmContinue('1.0.0')

      expect(result.results).toMatchObject([{ status: 'merged', pushed: true }])

      const pushed = await originSha(repo, 'release/v1.0.0')

      expect(await git(repo, 'rev-parse', `${pushed}^2`)).toBe(devSha)
      expect(await originSha(repo, 'dev')).not.toBe(devSha)
    })

    it('reports up-to-date when a teammate merged devSha, and removes the worktree and state', async () => {
      const { repo, root } = await codeConflictFixture()

      await handOff()

      const devSha = await git(repo, 'rev-parse', 'origin/dev')

      await resolve(repo, 'release/v1.0.0')
      await preview('1.0.0')

      const teammate = path.join(root, 'teammate')

      await git(repo, 'worktree', 'add', '-q', '--detach', teammate, 'origin/release/v1.0.0')
      await git(teammate, 'merge', '-q', '-X', 'ours', '--no-edit', devSha)
      await git(teammate, 'push', '-q', 'origin', 'HEAD:refs/heads/release/v1.0.0')

      const teammateSha = await originSha(repo, 'release/v1.0.0')
      const result = await confirmContinue('1.0.0')

      expect(result.results).toMatchObject([{ status: 'up-to-date', pushed: false }])
      expect(result.failedMerges).toBe(0)
      expect(await originSha(repo, 'release/v1.0.0')).toBe(teammateSha)

      const wt = worktreeOf(repo, 'release/v1.0.0')

      expect(await exists(wt)).toBe(false)
      expect(await hasRegistration(repo, wt)).toBe(false)
      expect(await exists(statePathOf(repo, 'release/v1.0.0'))).toBe(false)
    })
  })

  describe('rewind (AC 10)', () => {
    it('a force-rewind of origin/<b> to an ancestor blocks the branch and pushes nothing', async () => {
      const { repo } = await codeConflictFixture()

      await handOff()

      const baseSha = await git(repo, 'rev-parse', 'origin/release/v1.0.0')

      await resolve(repo, 'release/v1.0.0')
      await preview('1.0.0')
      await git(repo, 'push', '-q', '-f', 'origin', `${baseSha}~1:refs/heads/release/v1.0.0`)

      const rewound = await originSha(repo, 'release/v1.0.0')
      const result = await confirmContinue('1.0.0')

      expect(result.results).toMatchObject([{ status: 'blocked', blocked: { code: 'parents-mismatch' } }])
      expect(result.results[0]?.reason).toContain('rewound')
      expect(await originSha(repo, 'release/v1.0.0')).toBe(rewound)
    })

    it('a rewind while a later branch commits does not bring the dropped commit back', async () => {
      const { repo, origin } = await codeConflictFixture()

      await handOff()
      await resolve(repo, 'release/v1.0.0')
      await resolve(repo, 'release/v1.1.0')
      await preview('1.0.0,1.1.0')

      const dropped = await git(repo, 'rev-parse', 'origin/release/v1.0.0')

      await installHook(
        path.join(repo, '.git'),
        'pre-commit',
        `case "$PWD" in *release-v1-1-0) env -u GIT_DIR -u GIT_INDEX_FILE git -C ${origin} update-ref refs/heads/release/v1.0.0 ${dropped}~1;; esac`,
      )

      expect((await confirmContinue('1.0.0,1.1.0')).results).toMatchObject([
        { branch: 'release/v1.0.0', status: 'blocked', pushed: false, reason: expect.stringContaining('rewound') },
        { branch: 'release/v1.1.0', status: 'merged', pushed: true },
      ])

      expect(await originSha(repo, 'release/v1.0.0')).toBe(await git(repo, 'rev-parse', `${dropped}~1`))
    })

    it('a new commit on origin/<b> blocks the branch too', async () => {
      const { repo, root } = await codeConflictFixture()

      await handOff()
      await resolve(repo, 'release/v1.0.0')
      await preview('1.0.0')

      const other = path.join(root, 'other')

      await git(repo, 'worktree', 'add', '-q', '--detach', other, 'origin/release/v1.0.0')
      await write(other, 'hotfix.txt', 'hotfix\n')
      await git(other, 'add', 'hotfix.txt')
      await git(other, 'commit', '-qm', 'hotfix')
      await git(other, 'push', '-q', 'origin', 'HEAD:refs/heads/release/v1.0.0')

      const moved = await originSha(repo, 'release/v1.0.0')
      const result = await confirmContinue('1.0.0')

      expect(result.results).toMatchObject([{ status: 'blocked', blocked: { code: 'parents-mismatch' } }])
      expect(await originSha(repo, 'release/v1.0.0')).toBe(moved)
    })
  })

  describe('conflict kinds (AC 11)', () => {
    it('resolves a modify/delete either way, and the deletion lands', async () => {
      const { repo } = await makeFixture({
        base: {
          'package.json': '{"name":"fx","private":true}\n',
          'pnpm-lock.yaml': EMPTY_LOCKFILE,
          '.gitignore': 'node_modules\n',
          'md.txt': 'keep\n',
        },
        releases: {
          'release/v1.0.0': async (repo) => {
            await fs.rm(path.join(repo, 'md.txt'))
          },
          'release/v1.1.0': async (repo) => {
            await fs.rm(path.join(repo, 'md.txt'))
          },
        },
        dev: async (repo) => {
          await write(repo, 'md.txt', 'modified on dev\n')
        },
      })

      const handed = await handOff()

      expect(handed.results[0]?.resolution?.conflictPaths).toEqual(['md.txt'])

      await fs.rm(path.join(worktreeOf(repo, 'release/v1.0.0'), 'md.txt'))

      await preview('1.0.0,1.1.0', {})

      const result = await confirmContinue('1.0.0,1.1.0')

      expect(result.results).toMatchObject([
        { branch: 'release/v1.0.0', status: 'merged', pushed: true },
        { branch: 'release/v1.1.0', status: 'merged', pushed: true },
      ])

      await git(repo, 'fetch', '-q', 'origin')
      expect(await git(repo, 'ls-tree', '--name-only', 'origin/release/v1.0.0')).not.toContain('md.txt')
      expect(await git(repo, 'show', 'origin/release/v1.1.0:md.txt')).toBe('modified on dev')
    })

    it('puts every rename/rename path in conflictPaths, and the resolution passes the scope check', async () => {
      const { repo } = await makeFixture({
        base: {
          'package.json': '{"name":"fx","private":true}\n',
          'pnpm-lock.yaml': EMPTY_LOCKFILE,
          '.gitignore': 'node_modules\n',
          'ren.txt': 'original\n',
        },
        releases: {
          'release/v1.0.0': async (repo) => {
            await fs.rename(path.join(repo, 'ren.txt'), path.join(repo, 'rel-name.txt'))
          },
        },
        dev: async (repo) => {
          await fs.rename(path.join(repo, 'ren.txt'), path.join(repo, 'dev-name.txt'))
        },
      })

      const handed = await handOff()

      expect(handed.results[0]?.resolution?.conflictPaths).toEqual(
        expect.arrayContaining(['ren.txt', 'rel-name.txt', 'dev-name.txt']),
      )

      await fs.rm(path.join(worktreeOf(repo, 'release/v1.0.0'), 'rel-name.txt'))

      const { row } = await preview('1.0.0')

      expect(row.blocked).toBeUndefined()

      const result = await confirmContinue('1.0.0')

      expect(result.results).toMatchObject([{ status: 'merged', pushed: true }])
      await git(repo, 'fetch', '-q', 'origin')
      expect(await git(repo, 'ls-tree', '--name-only', 'origin/release/v1.0.0')).toContain('dev-name.txt')
    })

    it('labels a rerere pre-resolution as rerere, not agent', async () => {
      const { repo } = await codeConflictFixture()

      await git(repo, 'config', 'rerere.enabled', 'true')

      // Record a resolution once, the way an operator's earlier manual merge would have.
      await git(repo, 'switch', '-q', '--detach', 'origin/release/v1.0.0')

      await git(repo, 'merge', '-q', 'origin/dev').catch(() => {
        return ''
      })

      await write(repo, 'conflict.txt', 'line1\nrecorded\nline3\n')
      await git(repo, 'add', 'conflict.txt')
      await git(repo, 'rerere')
      await git(repo, 'merge', '--abort')
      await git(repo, 'switch', '-q', 'dev')

      const handed = await handOff()

      const entry = handed.results.find((candidate) => {
        return candidate.branch === 'release/v1.0.0'
      })

      expect(entry?.resolution?.rererePreResolved).toEqual(['conflict.txt'])

      const { row } = await preview('1.0.0')

      expect(row.rerereFiles).toEqual(['conflict.txt'])
      expect(row.resolutionDiff).toContain('# rerere (recorded resolution)\ndiff --git a/conflict.txt')
      expect(row.resolutionDiff).toContain('+recorded')
    })
  })

  it('a push that fails once resumes from the committed state and pushes the same sha (AC 12a)', async () => {
    const { repo, origin } = await codeConflictFixture()

    await handOff()

    await installHook(
      origin,
      'pre-receive',
      'if [ ! -f "$GIT_DIR/rejected-once" ]; then touch "$GIT_DIR/rejected-once"; echo "rejected once" >&2; exit 1; fi',
    )

    await resolve(repo, 'release/v1.0.0')
    await preview('1.0.0')

    const first = await confirmContinue('1.0.0')

    expect(first.results).toMatchObject([{ status: 'push-aborted', pushed: false }])

    const wt = worktreeOf(repo, 'release/v1.0.0')
    const mergeSha = first.results[0]?.mergeSha

    expect(await exists(wt)).toBe(true)
    expect(await git(wt, 'rev-parse', 'HEAD')).toBe(mergeSha)

    // Same argv, same approved tree: the resume must push the commit already made, not a new one.
    const second = await confirmContinue('1.0.0')

    expect(second.results).toMatchObject([{ status: 'merged', pushed: true, mergeSha }])
    expect(await originSha(repo, 'release/v1.0.0')).toBe(mergeSha)
  })

  describe('a ready branch beside a blocked one (AC 12)', () => {
    /** v1.0.0 resolved, v1.1.0 untouched; `verify` counts its own runs in a file outside both worktrees. */
    const halfResolved = async () => {
      const { repo, root } = await codeConflictFixture()
      const calls = path.join(root, 'verify-calls')

      await handOff()
      await resolve(repo, 'release/v1.0.0')

      const verifyCalls = async (): Promise<number> => {
        return (await fs.readFile(calls, 'utf8')).trim().split('\n').length
      }

      return { repo, verify: `echo run >> ${calls}`, verifyCalls, before: await originSha(repo, 'release/v1.1.0') }
    }

    afterEach(() => {
      setParsedArgv([])
    })

    it('the rerun names only the ready branch, and verify does not run again for either', async () => {
      const { repo, verify, verifyCalls, before } = await halfResolved()

      setParsedArgv(['node', 'infra-kit', 'release', 'merge-dev', '--continue', '--all', '--verify', verify, '--json'])

      const { status, plan, rerun = [] } = await preview(undefined, { all: true, verify })

      expect(status).toBe('confirmation_required')

      expect(
        plan.branches.map((row) => {
          return [row.branch, (row.blocked as { code?: string } | undefined)?.code]
        }),
      ).toEqual([
        ['release/v1.0.0', undefined],
        ['release/v1.1.0', 'markers-remaining'],
      ])

      expect(rerun.slice(0, 5)).toEqual(['release', 'merge-dev', '--continue', '--verify', verify])
      expect(rerun).not.toContain('--all')
      expect(rerun[rerun.indexOf('--versions') + 1]).toBe('release/v1.0.0')

      const callsAfterPreview = await verifyCalls()
      const result = await confirmContinue(rerun[rerun.indexOf('--versions') + 1], { verify })

      expect(result.results).toMatchObject([{ branch: 'release/v1.0.0', status: 'merged', pushed: true }])
      expect(result.failedMerges).toBe(0)
      expect(await verifyCalls()).toBe(callsAfterPreview)
      expect(await originSha(repo, 'release/v1.1.0')).toBe(before)
    })

    it.each([
      ['--versions', ['--versions', '1.0.0,1.1.0']],
      ['--versions=', ['--versions=1.0.0,1.1.0']],
      ['-v', ['-v', '1.0.0,1.1.0']],
      ['-a', ['-a']],
    ])('the rerun replaces the selection given as %s', async (_form, selection) => {
      await halfResolved()
      setParsedArgv(['node', 'infra-kit', 'release', 'merge-dev', '--continue', ...selection])

      const { rerun } = await preview('1.0.0,1.1.0')

      expect(rerun).toEqual([
        'release',
        'merge-dev',
        '--continue',
        '--versions',
        'release/v1.0.0',
        '--tree',
        approvedTree,
        '--yes',
      ])
    })

    it('a --yes does not prepare a branch that has no approved tree', async () => {
      const { repo, verify, verifyCalls } = await halfResolved()

      await preview('1.0.0', { verify })
      await resolve(repo, 'release/v1.1.0')

      const callsAfterPreview = await verifyCalls()
      const result = await confirmContinue(undefined, { all: true, verify })

      expect(result.results).toMatchObject([
        { branch: 'release/v1.0.0', status: 'merged', pushed: true },
        { branch: 'release/v1.1.0', status: 'tree-changed', pushed: false },
      ])

      expect(result.results[1]?.reason).toMatch(/^not approved: .*release\/v1\.1\.0/)
      expect(await verifyCalls()).toBe(callsAfterPreview)

      expect(await git(worktreeOf(repo, 'release/v1.1.0'), 'diff', '--name-only', '--diff-filter=U')).toBe(
        'conflict.txt',
      )
    })

    it('a human run commits the ready branch and still reports the blocked one, verified once', async () => {
      const { repo, verify, verifyCalls, before } = await halfResolved()

      vi.mocked(confirmOrExit).mockResolvedValueOnce(undefined)

      const { structuredContent: result } = await ghMergeDev({
        continue: true,
        all: true,
        verify,
        confirmedCommand: false,
      })

      expect(result.results).toMatchObject([
        { branch: 'release/v1.0.0', status: 'merged', pushed: true },
        { branch: 'release/v1.1.0', status: 'blocked', blocked: { code: 'markers-remaining' }, pushed: false },
      ])

      expect(result.failedMerges).toBe(1)
      expect(await verifyCalls()).toBe(1)
      expect(await originSha(repo, 'release/v1.1.0')).toBe(before)
    })
  })
})

describe('the scope of a conflict hand-off', () => {
  const RELEASE = 'release/v5.0.0'

  const manifest = (name: string, deps: Record<string, string> = {}): string => {
    return `${JSON.stringify({ name, version: '1.0.0', dependencies: deps })}\n`
  }

  const relock: Edit = async (repo) => {
    await $({ cwd: repo, quiet: true })`pnpm install --lockfile-only --ignore-scripts`
  }

  /**
   * `a.ts` conflicts; `b.ts` is changed by the release and `dev.ts` by dev only. `release` and `dev`
   * add to each side.
   */
  const scopeFixture = (extra: { release?: Edit; dev?: Edit } = {}): Promise<Fixture> => {
    return makeFixture({
      base: {
        'package.json': '{"name":"root","private":true}\n',
        'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
        '.gitignore': 'node_modules\n',
        'a.ts': 'base\n',
        'b.ts': 'base\n',
        'dev.ts': 'base\n',
        'untouched.ts': 'base\n',
        'tsconfig.json': '{}\n',
        'packages/a/package.json': manifest('a'),
        'packages/b/package.json': manifest('b'),
        'packages/c/package.json': manifest('c'),
      },
      prepareBase: relock,
      releases: {
        [RELEASE]: async (repo) => {
          await write(repo, 'a.ts', 'release\n')
          await write(repo, 'b.ts', 'release\n')
          await extra.release?.(repo)
        },
      },
      dev: async (repo) => {
        await write(repo, 'a.ts', 'dev\n')
        await write(repo, 'dev.ts', 'dev\n')
        await extra.dev?.(repo)
      },
    })
  }

  const handOffScope = async (extra?: Parameters<typeof scopeFixture>[0]) => {
    const { repo } = await scopeFixture(extra)
    const handed = await handOff()

    return { repo, wt: worktreeOf(repo, RELEASE), resolution: handed.results[0]?.resolution }
  }

  it('carries a fix in a file git merged cleanly, in one merge commit', async () => {
    const { repo, wt, resolution } = await handOffScope()

    expect(resolution).toMatchObject({ state: 'needs-agent', conflictPaths: ['a.ts'], editableCount: 3 })
    expect(resolution).not.toHaveProperty('editablePaths')

    expect(JSON.parse(await fs.readFile(resolution?.statePath ?? '', 'utf8')).editablePaths).toEqual([
      'a.ts',
      'b.ts',
      'dev.ts',
    ])

    await write(wt, 'a.ts', 'resolved\n')
    await write(wt, 'b.ts', 'fixed\n')

    expect((await preview('5.0.0')).row.blocked).toBeUndefined()
    expect((await confirmContinue('5.0.0')).results).toMatchObject([{ status: 'merged', pushed: true }])

    const pushed = await originSha(repo, RELEASE)

    expect(await git(repo, 'show', `${pushed}:a.ts`)).toBe('resolved')
    expect(await git(repo, 'show', `${pushed}:b.ts`)).toBe('fixed')
    expect((await git(repo, 'rev-list', '--parents', '-n', '1', pushed)).split(' ')).toHaveLength(3)
  })

  it.each(['untouched.ts', 'new.ts', 'tsconfig.json'])('refuses %s', async (file) => {
    const { wt } = await handOffScope()

    await write(wt, 'a.ts', 'resolved\n')
    await write(wt, file, '{"edited":true}\n')

    expect((await preview('5.0.0')).row.blocked).toMatchObject({ code: 'out-of-scope-edit', paths: [file] })
  })

  it('refuses check configuration that only one side changed', async () => {
    const changed = await handOffScope({
      release: (repo) => {
        return write(repo, 'tsconfig.json', '{"release":true}\n')
      },
    })

    await write(changed.wt, 'a.ts', 'resolved\n')
    await write(changed.wt, 'tsconfig.json', '{}\n')

    expect((await preview('5.0.0')).row.blocked).toMatchObject({
      code: 'out-of-scope-edit',
      paths: ['tsconfig.json'],
    })
  })

  it('accepts check configuration that conflicted', async () => {
    const conflicted = await handOffScope({
      release: (repo) => {
        return write(repo, 'tsconfig.json', '{"release":true}\n')
      },
      dev: (repo) => {
        return write(repo, 'tsconfig.json', '{"dev":true}\n')
      },
    })

    expect(conflicted.resolution?.conflictPaths).toEqual(['a.ts', 'tsconfig.json'])
    await write(conflicted.wt, 'a.ts', 'resolved\n')
    await write(conflicted.wt, 'tsconfig.json', '{}\n')

    const { row } = await preview('5.0.0')

    expect(row.blocked).toBeUndefined()
    expect(row.flagged).toEqual([{ path: 'tsconfig.json', why: 'check configuration resolved inside a conflict' }])
  })

  it('finds a leftover marker although the file is in the editable scope', async () => {
    await handOffScope()

    expect((await preview('5.0.0')).row.blocked).toMatchObject({ code: 'markers-remaining', paths: ['a.ts'] })
  })

  describe('the lockfile, on the first preview', () => {
    const addDependency = (pkg: string): Edit => {
      return async (repo) => {
        await write(repo, `packages/${pkg}/package.json`, manifest(pkg, { b: 'workspace:*' }))
        await relock(repo)
      }
    }

    it('is rebuilt when a manifest was edited, although it merged cleanly', async () => {
      const { repo, wt } = await handOffScope({ release: addDependency('a') })

      await write(wt, 'a.ts', 'resolved\n')
      await write(wt, 'packages/a/package.json', manifest('a', { c: 'workspace:*' }))

      const { row } = await preview('5.0.0')

      expect(row.blocked).toBeUndefined()
      expect(row.lockfileMerged).toBe(true)
      await confirmContinue('5.0.0')

      const lockfile = await git(repo, 'show', `${await originSha(repo, RELEASE)}:pnpm-lock.yaml`)

      expect(lockfile).toMatch(/packages\/a:\n {4}dependencies:\n {6}c:/)
    })

    it('is rebuilt when both sides changed it', async () => {
      const { wt } = await handOffScope({ release: addDependency('a'), dev: addDependency('c') })

      await write(wt, 'a.ts', 'resolved\n')

      const { row } = await preview('5.0.0')

      expect(row.conflictPaths).toEqual(['a.ts'])
      expect(row.blocked).toBeUndefined()
      expect(row.lockfileMerged).toBe(true)
    })

    it('is rebuilt when it conflicted beside code', async () => {
      const { wt } = await handOffScope({
        release: async (repo) => {
          await write(repo, 'packages/a/package.json', manifest('a', { b: 'workspace:*' }))
          await relock(repo)
        },
        dev: async (repo) => {
          await write(repo, 'packages/a/package.json', manifest('a', { c: 'workspace:*' }))
          await relock(repo)
        },
      })

      await write(wt, 'a.ts', 'resolved\n')
      await write(wt, 'packages/a/package.json', manifest('a', { b: 'workspace:*', c: 'workspace:*' }))

      const { row } = await preview('5.0.0')

      expect(row.conflictPaths).toContain('pnpm-lock.yaml')
      expect(row.blocked).toBeUndefined()
      expect(row.lockfileMerged).toBe(true)
    })

    it('stays as git merged it when only dev changed it', async () => {
      const { repo, wt } = await handOffScope({ dev: addDependency('c') })

      await write(wt, 'a.ts', 'resolved\n')

      const { row } = await preview('5.0.0')

      expect(row.blocked).toBeUndefined()
      expect(row.lockfileMerged).toBe(false)
      await confirmContinue('5.0.0')

      expect(await git(repo, 'show', `${await originSha(repo, RELEASE)}:pnpm-lock.yaml`)).toBe(
        await git(repo, 'show', 'origin/dev:pnpm-lock.yaml'),
      )
    })
  })

  describe('edits outside the conflicts', () => {
    /** Resolves the conflict, and edits, rewrites and deletes files that merged cleanly. */
    const resolveWithEdits = async () => {
      const scope = await handOffScope({
        release: async (repo) => {
          await write(repo, 'deploy.ts', 'release\n')
          await write(repo, 'gone.ts', 'release\n')
        },
      })

      await write(scope.wt, 'a.ts', 'resolved\n')
      await write(scope.wt, 'b.ts', 'fixed\nmore\n')
      await write(scope.wt, 'deploy.ts', 'moved\n')
      await fs.rm(path.join(scope.wt, 'gone.ts'))

      return scope
    }

    const OUTSIDE = [
      { path: 'b.ts', added: 2, removed: 1 },
      { path: 'deploy.ts', added: 1, removed: 1 },
      { path: 'gone.ts', added: 0, removed: 1, deleted: true },
    ]

    const FLAGGED = ['deploy.ts', 'gone.ts'].map((file) => {
      return { path: file, why: expect.any(String) }
    })

    const BODY = [
      `Merge remote-tracking branch 'origin/dev' into ${RELEASE}`,
      '',
      'Edits outside conflicts (3):',
      '- deploy.ts (+1 -1, flagged)',
      '- gone.ts (deleted, flagged)',
      '- b.ts (+2 -1)',
    ].join('\n')

    it('are listed on the preview, on the result and in the merge commit, and equal git’s own numstat', async () => {
      const { repo } = await resolveWithEdits()
      const { autoMergeTree } = JSON.parse(await fs.readFile(statePathOf(repo, RELEASE), 'utf8'))
      const { row } = await preview('5.0.0')

      expect(row.outsideConflict).toEqual(OUTSIDE)
      expect(row.flagged).toEqual(FLAGGED)

      const [result] = (await confirmContinue('5.0.0')).results

      expect(result).toMatchObject({ status: 'merged', outsideConflict: OUTSIDE, flagged: FLAGGED })
      expect(await git(repo, 'log', '-1', '--format=%B', result?.mergeSha ?? '')).toBe(BODY)
      const tree = await git(repo, 'rev-parse', `${result?.mergeSha}^{tree}`)

      expect(approvedTree).toBe(`${RELEASE}=${tree}`)

      expect(
        (await git(repo, 'diff', '--numstat', '--no-renames', autoMergeTree, result?.mergeSha ?? ''))
          .split('\n')
          .filter((line) => {
            return !line.endsWith('\ta.ts')
          }),
      ).toEqual(['2\t1\tb.ts', '1\t1\tdeploy.ts', '0\t1\tgone.ts'])
    })

    it('are in the commit body once after a failed push and a resume, which still reports them', async () => {
      const { repo } = await resolveWithEdits()
      const bare = await git(repo, 'config', 'remote.origin.url')

      await preview('5.0.0')
      await installHook(bare, 'pre-receive', 'exit 1')

      expect((await confirmContinue('5.0.0')).results).toMatchObject([{ status: 'push-aborted' }])

      await fs.rm(path.join(bare, 'hooks', 'pre-receive'))

      const [result] = (await confirmContinue('5.0.0')).results

      expect(result).toMatchObject({ status: 'merged', outsideConflict: OUTSIDE })
      expect(await git(repo, 'log', '-1', '--format=%B', result?.mergeSha ?? '')).toBe(BODY)
    })

    it('add nothing to the commit when there are none', async () => {
      const { repo, wt } = await handOffScope()

      await write(wt, 'a.ts', 'resolved\n')

      expect((await preview('5.0.0')).row).toMatchObject({ outsideConflict: [], flagged: [] })
      await confirmContinue('5.0.0')

      expect(await git(repo, 'log', '-1', '--format=%B', await originSha(repo, RELEASE))).toBe(
        `Merge remote-tracking branch 'origin/dev' into ${RELEASE}`,
      )
    })
  })

  it('a hand-off of an older CLI keeps its narrow scope', async () => {
    const { repo, wt } = await handOffScope()
    const stateFile = statePathOf(repo, RELEASE)

    const older = JSON.parse(await fs.readFile(stateFile, 'utf8'))

    delete older.editablePaths
    delete older.lockfileBothSides
    await fs.writeFile(stateFile, JSON.stringify(older))
    await write(wt, 'a.ts', 'resolved\n')
    await write(wt, 'b.ts', 'fixed\n')

    expect((await preview('5.0.0')).row.blocked).toMatchObject({
      code: 'out-of-scope-edit',
      paths: ['b.ts'],
      detail: 'only the conflicted paths may change',
    })

    await write(wt, 'b.ts', 'release\n')

    expect((await preview('5.0.0')).row.blocked).toBeUndefined()
  })
})

describe('lockfile-only conflict (AC 3, S0-PASS)', () => {
  // Needs the npm registry (or a warm pnpm metadata cache) for ms / is-odd / is-number.
  const lockfileFixture = (): Promise<Fixture> => {
    return makeFixture({
      base: {
        'package.json': '{"name":"root","private":true}\n',
        'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
        '.gitignore': 'node_modules\n',
        'packages/a/package.json': '{"name":"a","version":"1.0.0","dependencies":{"ms":"2.0.0"}}\n',
        'packages/b/package.json': '{"name":"b","version":"1.0.0"}\n',
      },
      // Lock ms at 2.0.0, then widen the range: a re-resolve from scratch would pick 2.1.x.
      prepareBase: async (repo) => {
        await $({ cwd: repo, quiet: true })`pnpm install --lockfile-only --ignore-scripts`
        await write(repo, 'packages/a/package.json', '{"name":"a","version":"1.0.0","dependencies":{"ms":"^2.0.0"}}\n')
        await $({ cwd: repo, quiet: true })`pnpm install --lockfile-only --ignore-scripts`
      },
      releases: {
        'release/v2.0.0': async (repo) => {
          await write(
            repo,
            'packages/a/package.json',
            '{"name":"a","version":"1.0.0","dependencies":{"ms":"^2.0.0","is-odd":"^3.0.1"}}\n',
          )

          await $({ cwd: repo, quiet: true })`pnpm install --lockfile-only --ignore-scripts`
        },
      },
      dev: async (repo) => {
        await write(
          repo,
          'packages/b/package.json',
          '{"name":"b","version":"1.0.0","dependencies":{"is-number":"^7.0.0"}}\n',
        )

        await $({ cwd: repo, quiet: true })`pnpm install --lockfile-only --ignore-scripts`
      },
    })
  }

  it('merges pnpm-lock.yaml from dev’s side, keeps ranged pins, and pushes with parents (baseSha, devSha)', async () => {
    const { repo } = await lockfileFixture()
    const baseSha = await git(repo, 'rev-parse', 'origin/release/v2.0.0')
    const devSha = await git(repo, 'rev-parse', 'origin/dev')
    const handed = await handOff()

    expect(handed.results[0]?.resolution).toMatchObject({
      state: 'lockfile-only',
      lockfileOnly: true,
      conflictPaths: ['pnpm-lock.yaml'],
    })

    const { row } = await preview('2.0.0')

    expect(row).toMatchObject({ lockfileMerged: true, verify: { ok: true } })
    expect(row.blocked).toBeUndefined()
    expect(row.lockfileDiffStat.vsDev).toContain('pnpm-lock.yaml')

    const result = await confirmContinue('2.0.0')

    expect(result.results).toMatchObject([{ status: 'merged', pushed: true }])

    const pushed = await originSha(repo, 'release/v2.0.0')

    expect(await git(repo, 'rev-list', '--parents', '-n', '1', pushed)).toBe(`${pushed} ${baseSha} ${devSha}`)

    const lockfile = await git(repo, 'show', `${pushed}:pnpm-lock.yaml`)

    expect(lockfile).not.toMatch(/^<{7}|^>{7}/m)
    expect(lockfile).toContain('is-odd@3.0.1')
    expect(lockfile).toMatch(/is-number@7\./)
    expect(lockfile).toContain('ms@2.0.0')
    expect(lockfile).not.toMatch(/ms@2\.1\./)
  })

  it('replaces a lockfile the agent staged by hand, blocks once, and never pushes it', async () => {
    const { repo } = await lockfileFixture()

    await handOff()

    const wt = worktreeOf(repo, 'release/v2.0.0')

    await fs.writeFile(path.join(wt, 'pnpm-lock.yaml'), `${await git(wt, 'show', ':3:pnpm-lock.yaml')}\n# hand-made\n`)
    await git(wt, 'add', 'pnpm-lock.yaml')

    const first = await preview('2.0.0')

    expect(first.status).toBe('refused')
    expect(first.row.blocked).toMatchObject({ code: 'out-of-scope-edit', paths: ['pnpm-lock.yaml'] })
    expect(await git(wt, 'show', ':pnpm-lock.yaml')).not.toContain('hand-made')

    const second = await preview('2.0.0')

    expect(second.row.blocked).toBeUndefined()

    const result = await confirmContinue('2.0.0')

    expect(result.results).toMatchObject([{ status: 'merged', pushed: true }])

    expect(await git(repo, 'show', `${await originSha(repo, 'release/v2.0.0')}:pnpm-lock.yaml`)).not.toContain(
      'hand-made',
    )
  })

  it('a registry move after the preview does not refuse the previewed tree', async () => {
    const { repo } = await lockfileFixture()

    await handOff()

    const wt = worktreeOf(repo, 'release/v2.0.0')
    const stateFile = statePathOf(repo, 'release/v2.0.0')

    await preview('2.0.0')

    // Stand in for "the registry resolved this at the preview": every record of that preview names a
    // lockfile that a rebuild would not reproduce now.
    await fs.appendFile(path.join(wt, 'pnpm-lock.yaml'), '\n# resolved at the preview\n')
    await git(wt, 'add', 'pnpm-lock.yaml')

    const state = JSON.parse(await fs.readFile(stateFile, 'utf8'))
    const tree = await git(wt, 'write-tree')

    state.lockfileBlob = await git(wt, 'rev-parse', ':pnpm-lock.yaml')
    state.previewedTree = tree
    state.verified.treeSha = tree
    await fs.writeFile(stateFile, JSON.stringify(state))

    const result = await confirmContinue('2.0.0', { tree: `release/v2.0.0=${tree}` })

    expect(result.results).toMatchObject([{ status: 'merged', pushed: true }])
    expect(await git(repo, 'rev-parse', `${result.results[0]?.mergeSha}^{tree}`)).toBe(tree)
  })

  it('an unstaged change to the rebuilt lockfile is put back, not left to block every preview', async () => {
    const { repo } = await lockfileFixture()

    await handOff()
    await preview('2.0.0')
    await fs.appendFile(path.join(worktreeOf(repo, 'release/v2.0.0'), 'pnpm-lock.yaml'), '\n# stray\n')

    expect((await preview('2.0.0')).row.blocked).toBeUndefined()
  })

  it('names a registry move, not a foreign edit, when the rebuild differs from the CLI’s own last rebuild', async () => {
    const { repo } = await lockfileFixture()

    await handOff()

    const wt = worktreeOf(repo, 'release/v2.0.0')

    expect((await preview('2.0.0')).row.blocked).toBeUndefined()

    // Stand in for "pnpm resolved differently last time": the staged lockfile and the state file's
    // record of the CLI's last rebuild both name a blob the next rebuild will not reproduce.
    await fs.writeFile(
      path.join(wt, 'pnpm-lock.yaml'),
      `${await git(wt, 'show', ':pnpm-lock.yaml')}\n# older resolve\n`,
    )

    await git(wt, 'add', 'pnpm-lock.yaml')

    const stateDir = path.join(
      await git(repo, 'rev-parse', '--path-format=absolute', '--git-common-dir'),
      'infra-kit',
      'merge-dev-resolutions',
    )

    const [stateName] = await fs.readdir(stateDir)
    const stateFile = path.join(stateDir, stateName as string)
    const state = JSON.parse(await fs.readFile(stateFile, 'utf8'))

    state.lockfileBlob = await git(wt, 'rev-parse', ':pnpm-lock.yaml')
    await fs.writeFile(stateFile, JSON.stringify(state))

    const drifted = await preview('2.0.0')

    expect(drifted.row.blocked).toMatchObject({ code: 'tree-changed', paths: ['pnpm-lock.yaml'] })
    expect(drifted.row.blocked.detail).toContain('registry moved')
    expect(drifted.row.blocked.detail).not.toContain('something other than the CLI')
    expect(await git(wt, 'show', ':pnpm-lock.yaml')).not.toContain('older resolve')
    expect((await preview('2.0.0')).row.blocked).toBeUndefined()
  })
})

describe('a clean merge that fails verify is handed off', () => {
  // Fails on `release/v1.2.0`'s clean merge until its own file is fixed.
  const verify = 'test "$(cat release-1-2.txt 2>/dev/null || echo fixed)" = fixed'

  const handOffWithVerify = async () => {
    return (await ghMergeDev({ all: true, keepConflicts: true, verify, confirmedCommand: true })).structuredContent
  }

  it('is not pushed, and lands mid-merge with both sides as its editable scope', async () => {
    const { repo } = await codeConflictFixture()
    const before = await originSha(repo, 'release/v1.2.0')
    const baseSha = await git(repo, 'rev-parse', 'origin/release/v1.2.0')
    const devSha = await git(repo, 'rev-parse', 'origin/dev')

    const result = await handOffWithVerify()

    const entry = result.results.find((candidate) => {
      return candidate.branch === 'release/v1.2.0'
    })

    expect(entry).toMatchObject({ status: 'verify-failed', pushed: false })

    expect(entry?.resolution).toMatchObject({
      state: 'verify-failed',
      baseSha,
      devSha,
      conflictPaths: [],
      editablePaths: ['conflict.txt', 'from-dev.txt', 'release-1-2.txt'],
    })

    expect(await originSha(repo, 'release/v1.2.0')).toBe(before)

    const wt = worktreeOf(repo, 'release/v1.2.0')

    expect(await git(wt, 'rev-parse', 'HEAD')).toBe(baseSha)
    expect(await git(wt, 'rev-parse', 'MERGE_HEAD')).toBe(devSha)
  })

  // Four previews and a confirm, each running its own `pnpm install`.
  it('blocks on verify until fixed in scope, then commits and pushes the fix inside the merge', async () => {
    const { repo } = await codeConflictFixture()

    await handOffWithVerify()

    const baseSha = await git(repo, 'rev-parse', 'origin/release/v1.2.0')
    const devSha = await git(repo, 'rev-parse', 'origin/dev')
    const wt = worktreeOf(repo, 'release/v1.2.0')

    expect((await preview('1.2.0', { verify })).row.blocked).toMatchObject({ code: 'verify-failed' })

    await write(wt, 'base.txt', 'outside the merge\n')

    expect((await preview('1.2.0', { verify })).row.blocked).toMatchObject({
      code: 'out-of-scope-edit',
      paths: ['base.txt'],
    })

    await write(wt, 'base.txt', 'base\n')
    await write(wt, 'release-1-2.txt', 'fixed\n')

    const { row } = await preview('1.2.0', { verify })

    expect(row.blocked).toBeUndefined()
    expect(row.resolutionDiff).toContain('+fixed')

    const result = await confirmContinue('1.2.0', { verify })

    expect(result.results).toMatchObject([{ branch: 'release/v1.2.0', status: 'merged', pushed: true }])

    const pushed = await originSha(repo, 'release/v1.2.0')

    expect(await git(repo, 'rev-list', '--parents', '-n', '1', pushed)).toBe(`${pushed} ${baseSha} ${devSha}`)
    expect(await git(repo, 'show', `${pushed}:release-1-2.txt`)).toBe('fixed')
    expect(await exists(statePathOf(repo, 'release/v1.2.0'))).toBe(false)
  }, 30_000)

  it('an untouched hand-off still fails its own verify on a --continue that names none', async () => {
    const { repo } = await codeConflictFixture()

    await handOffWithVerify()

    const before = await originSha(repo, 'release/v1.2.0')
    const { row } = await preview('1.2.0')

    expect(row.blocked).toMatchObject({ code: 'verify-failed' })
    expect(row.verify.command).toContain(verify)

    const result = await confirmContinue('1.2.0', { tree: `release/v1.2.0=${'0'.repeat(40)}` })

    expect(result.results).toMatchObject([{ branch: 'release/v1.2.0', pushed: false }])
    expect(await originSha(repo, 'release/v1.2.0')).toBe(before)
  })

  it('a second run names both the verify failure and the hand-off already in progress, and keeps its work', async () => {
    const { repo } = await codeConflictFixture()

    await handOffWithVerify()

    const wt = worktreeOf(repo, 'release/v1.2.0')

    await write(wt, 'release-1-2.txt', 'work in progress\n')

    const again = await handOffWithVerify()

    const entry = again.results.find((candidate) => {
      return candidate.branch === 'release/v1.2.0'
    })

    expect(entry).toMatchObject({ status: 'verify-failed', pushed: false, resolution: { state: 'exists' } })

    const [verifyReason, handOffReason] = entry?.reason?.split('\nhand-off: ') ?? []

    expect(verifyReason).toBeTruthy()
    expect(handOffReason).toMatch(/^resolution-exists: /)
    expect(await fs.readFile(path.join(wt, 'release-1-2.txt'), 'utf8')).toBe('work in progress\n')
  })

  it.each(['this CLI', '0.70.x, which listed it as editable'])(
    'refuses check configuration one side changed, in a record of %s',
    async (writer) => {
      const { repo } = await makeFixture({
        base: {
          'package.json': '{"name":"fx","private":true}\n',
          'pnpm-lock.yaml': EMPTY_LOCKFILE,
          'tsconfig.json': '{}\n',
        },
        releases: {
          'release/v1.2.0': async (dir) => {
            await write(dir, 'release-1-2.txt', 'broken\n')
            await write(dir, 'tsconfig.json', '{"strict":true}\n')
          },
        },
        dev: async (dir) => {
          await write(dir, 'from-dev.txt', 'dev\n')
        },
      })

      await handOffWithVerify()

      const stateFile = statePathOf(repo, 'release/v1.2.0')
      const state = JSON.parse(await fs.readFile(stateFile, 'utf8'))

      expect(state.editablePaths).toEqual(['from-dev.txt', 'release-1-2.txt'])

      if (writer !== 'this CLI') {
        state.editablePaths.push('tsconfig.json')
        await fs.writeFile(stateFile, JSON.stringify(state))
      }

      await write(worktreeOf(repo, 'release/v1.2.0'), 'tsconfig.json', '{}\n')

      expect((await preview('1.2.0')).row.blocked).toMatchObject({
        code: 'out-of-scope-edit',
        paths: ['tsconfig.json'],
      })
    },
  )

  it('--abort drops the hand-off and pushes nothing', async () => {
    const { repo } = await codeConflictFixture()

    await handOffWithVerify()

    const before = await originSha(repo, 'release/v1.2.0')
    const wt = worktreeOf(repo, 'release/v1.2.0')
    const result = await ghMergeDev({ abort: true, versions: '1.2.0', confirmedCommand: true })

    expect(result.structuredContent.results).toMatchObject([{ branch: 'release/v1.2.0', status: 'aborted' }])
    expect(await exists(wt)).toBe(false)
    expect(await hasRegistration(repo, wt)).toBe(false)
    expect(await exists(statePathOf(repo, 'release/v1.2.0'))).toBe(false)
    expect(await originSha(repo, 'release/v1.2.0')).toBe(before)
  })

  it('a push that fails once resumes from the committed fix and pushes the same sha', async () => {
    const { repo, origin } = await codeConflictFixture()

    await handOffWithVerify()

    const baseSha = await git(repo, 'rev-parse', 'origin/release/v1.2.0')
    const devSha = await git(repo, 'rev-parse', 'origin/dev')

    await installHook(
      origin,
      'pre-receive',
      'if [ ! -f "$GIT_DIR/rejected-once" ]; then touch "$GIT_DIR/rejected-once"; echo "rejected once" >&2; exit 1; fi',
    )

    await write(worktreeOf(repo, 'release/v1.2.0'), 'release-1-2.txt', 'fixed\n')

    expect((await preview('1.2.0')).row.blocked).toBeUndefined()

    const first = await confirmContinue('1.2.0')

    expect(first.results).toMatchObject([{ status: 'push-aborted', pushed: false }])

    const mergeSha = first.results[0]?.mergeSha
    const second = await confirmContinue('1.2.0')

    expect(second.results).toMatchObject([{ status: 'merged', pushed: true, mergeSha }])
    expect(await git(repo, 'rev-list', '--parents', '-n', '1', mergeSha!)).toBe(`${mergeSha} ${baseSha} ${devSha}`)
  }, 30_000)

  it('a fast-forward that fails verify is dev failing: reported, never handed off', async () => {
    const { repo } = await codeConflictFixture()

    await git(repo, 'push', '-q', '-f', 'origin', 'origin/dev~1:refs/heads/release/v1.2.0')
    await git(repo, 'fetch', '-q', 'origin')

    const result = (
      await ghMergeDev({ all: true, keepConflicts: true, verify: 'test -f never-there', confirmedCommand: true })
    ).structuredContent

    const entry = result.results.find((candidate) => {
      return candidate.branch === 'release/v1.2.0'
    })

    expect(entry).toMatchObject({ status: 'verify-failed', pushed: false })
    expect(entry?.resolution).toBeUndefined()
    expect(await exists(statePathOf(repo, 'release/v1.2.0'))).toBe(false)
  })

  it('a branch that no longer needs the merge is not handed off', async () => {
    const { repo } = await codeConflictFixture()
    const devSha = await git(repo, 'rev-parse', 'origin/dev')
    const teammate = path.join(path.dirname(repo), 'teammate')

    await git(repo, 'worktree', 'add', '-q', '--detach', teammate, 'origin/release/v1.2.0')
    await git(teammate, 'merge', '-q', '--no-edit', devSha)
    await git(teammate, 'push', '-q', 'origin', 'HEAD:refs/heads/release/v1.2.0')
    await git(repo, 'fetch', '-q', 'origin')

    const outcomes = await handOffBranches({
      cwd: repo,
      conflicted: [],
      verifyFailed: ['release/v1.2.0'],
      devSha,
      integrationRef: 'origin/dev',
    })

    expect(outcomes.get('release/v1.2.0')).toEqual({ reason: expect.stringContaining('no longer reproduces') })
    expect(await exists(worktreeOf(repo, 'release/v1.2.0'))).toBe(false)
    expect(await exists(statePathOf(repo, 'release/v1.2.0'))).toBe(false)
  })

  it('keeps git’s lockfile when the fix touches no manifest, and refuses a hand edit to it', async () => {
    const { repo } = await makeFixture({
      base: {
        'package.json': '{"name":"fx","private":true}\n',
        'pnpm-lock.yaml': EMPTY_LOCKFILE,
        '.gitignore': 'node_modules\n',
        'release-1-2.txt': 'base\n',
      },
      releases: {
        'release/v1.2.0': async (repo) => {
          await write(repo, 'release-1-2.txt', 'clean\n')
        },
      },
      dev: async (repo) => {
        await write(repo, 'package.json', '{"name":"fx","private":true,"description":"dev"}\n')
      },
    })

    await handOffWithVerify()

    const wt = worktreeOf(repo, 'release/v1.2.0')

    await write(wt, 'release-1-2.txt', 'fixed\n')
    await write(wt, 'pnpm-lock.yaml', `${EMPTY_LOCKFILE}\n# hand-made\n`)

    expect((await preview('1.2.0')).row.blocked).toMatchObject({ code: 'out-of-scope-edit', paths: ['pnpm-lock.yaml'] })

    await write(wt, 'pnpm-lock.yaml', EMPTY_LOCKFILE)

    const { row } = await preview('1.2.0')

    expect(row.blocked).toBeUndefined()
    expect(row.lockfileMerged).toBe(false)
    expect(row.lockfileDiffStat).toBeUndefined()
  }, 30_000)

  // Workspace-only dependencies, so pnpm never needs the registry.
  it('a manifest fix gets its lockfile rebuilt by the CLI, without a spurious block', async () => {
    const { repo } = await makeFixture({
      base: {
        'package.json': '{"name":"root","private":true}\n',
        'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
        '.gitignore': 'node_modules\n',
        'packages/a/package.json': '{"name":"a","version":"1.0.0"}\n',
        'packages/b/package.json': '{"name":"b","version":"1.0.0"}\n',
      },
      prepareBase: async (repo) => {
        await $({ cwd: repo, quiet: true })`pnpm install --lockfile-only --ignore-scripts`
      },
      releases: {
        'release/v3.0.0': async (repo) => {
          await write(
            repo,
            'packages/a/package.json',
            '{"name":"a","version":"1.0.0","dependencies":{"b":"workspace:*"}}\n',
          )

          await $({ cwd: repo, quiet: true })`pnpm install --lockfile-only --ignore-scripts`
        },
      },
      // dev renames b: release's dependency on it now names a package that is gone.
      dev: async (repo) => {
        await write(repo, 'packages/b/package.json', '{"name":"b2","version":"1.0.0"}\n')
      },
    })

    const renamed = 'grep -q b2 packages/a/package.json'

    const result = (
      await ghMergeDev({
        all: true,
        keepConflicts: true,
        verify: `pnpm install --frozen-lockfile --ignore-scripts && ${renamed}`,
        confirmedCommand: true,
      })
    ).structuredContent

    expect(result.results[0]?.resolution?.editablePaths).toEqual(['packages/a/package.json', 'packages/b/package.json'])

    await write(
      worktreeOf(repo, 'release/v3.0.0'),
      'packages/a/package.json',
      '{"name":"a","version":"1.0.0","dependencies":{"b2":"workspace:*"}}\n',
    )

    const { row } = await preview('3.0.0')

    expect(row.blocked).toBeUndefined()
    expect(row.lockfileMerged).toBe(true)

    const pushed = await confirmContinue('3.0.0')

    expect(pushed.results).toMatchObject([{ branch: 'release/v3.0.0', status: 'merged', pushed: true }])
    expect(await git(repo, 'show', `${await originSha(repo, 'release/v3.0.0')}:pnpm-lock.yaml`)).toContain('b2')
  }, 30_000)

  it('a lockfile both sides changed is rebuilt by the CLI even when the fix touches no manifest', async () => {
    const workspaceDep = (name: string): string => {
      return `{"name":"${name}","version":"1.0.0","dependencies":{"b":"workspace:*"}}\n`
    }

    const lockfileOnly = async (repo: string): Promise<void> => {
      await $({ cwd: repo, quiet: true })`pnpm install --lockfile-only --ignore-scripts`
    }

    const { repo } = await makeFixture({
      base: {
        'package.json': '{"name":"root","private":true}\n',
        'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
        '.gitignore': 'node_modules\n',
        'note.txt': 'base\n',
        'packages/a/package.json': '{"name":"a","version":"1.0.0"}\n',
        'packages/b/package.json': '{"name":"b","version":"1.0.0"}\n',
        'packages/c/package.json': '{"name":"c","version":"1.0.0"}\n',
      },
      prepareBase: lockfileOnly,
      releases: {
        'release/v4.0.0': async (repo) => {
          await write(repo, 'packages/a/package.json', workspaceDep('a'))
          await write(repo, 'note.txt', 'broken\n')
          await lockfileOnly(repo)
        },
      },
      dev: async (repo) => {
        await write(repo, 'packages/c/package.json', workspaceDep('c'))
        await lockfileOnly(repo)
      },
    })

    const result = (
      await ghMergeDev({ all: true, keepConflicts: true, verify: 'grep -q fixed note.txt', confirmedCommand: true })
    ).structuredContent

    expect(result.results[0]?.resolution).toMatchObject({ state: 'verify-failed', conflictPaths: [] })

    await write(worktreeOf(repo, 'release/v4.0.0'), 'note.txt', 'fixed\n')

    const { row } = await preview('4.0.0')

    expect(row.blocked).toBeUndefined()
    expect(row.lockfileMerged).toBe(true)

    const pushed = await confirmContinue('4.0.0')

    expect(pushed.results).toMatchObject([{ branch: 'release/v4.0.0', status: 'merged', pushed: true }])

    const lockfile = await git(repo, 'show', `${await originSha(repo, 'release/v4.0.0')}:pnpm-lock.yaml`)

    expect(lockfile).toContain('packages/a:\n    dependencies:')
    expect(lockfile).toContain('packages/c:\n    dependencies:')
  }, 30_000)
})

/** Three releases that all merge clean, for a run in which one of them moves on origin. */
const threeCleanFixture = (): Promise<Fixture> => {
  const addFile = (name: string): Edit => {
    return async (repo) => {
      await write(repo, name, 'clean\n')
    }
  }

  return makeFixture({
    base: { 'base.txt': 'base\n' },
    releases: {
      'release/v1.0.0': async (repo) => {
        // Two commits, so a rewind by one still leaves the branch ahead of dev's base.
        await write(repo, 'first.txt', 'first\n')
        await git(repo, 'add', '-A')
        await git(repo, 'commit', '-qm', 'first')
        await write(repo, 'second.txt', 'second\n')
      },
      'release/v1.1.0': addFile('one.txt'),
      'release/v1.2.0': addFile('two.txt'),
    },
    dev: addFile('from-dev.txt'),
  })
}

describe('--hold', () => {
  const HELD = 'release/v1.2.0'
  const REASON = 'gate 20: routes without a token check'

  const holdFile = (repo: string, branch = HELD): string => {
    return path.join(repo, '.git', 'infra-kit', 'merge-dev-holds', `${branch.replace(/[^\w-]+/g, '-')}.json`)
  }

  /** Shell that stores a hold on `branch`, for a verify or a hook: the human speaks while a run works. */
  const holdFromShell = (repo: string, branch: string, content?: string): string => {
    const file = holdFile(repo, branch)
    const stored = content ?? JSON.stringify({ branch, reason: REASON, createdAt: '2027-01-01T00:00:00Z' })

    return `mkdir -p ${path.dirname(file)} && printf '%s' '${stored}' > ${file}`
  }

  const hold = async (versions: string, reason = REASON) => {
    return (await ghMergeDev({ hold: reason, versions, confirmedCommand: false })).structuredContent
  }

  const release = (versions: string) => {
    return ghMergeDev({ hold: false, versions, confirmedCommand: false })
  }

  const rejection = async (run: Promise<unknown>): Promise<Error> => {
    return run.then(
      () => {
        throw new Error('expected a refusal')
      },
      (error: unknown) => {
        return error as Error
      },
    )
  }

  const heldBranches = async (repo: string): Promise<string[]> => {
    return (await readHolds(repo)).map((entry) => {
      return entry.branch
    })
  }

  it.each([['flag' as const], [null]])(
    'keeps a clean branch out of --all, unverified (agent mode: %s)',
    async (source) => {
      const { repo, root } = await threeCleanFixture()
      const before = await originSha(repo, HELD)
      const calls = path.join(root, 'calls')

      agentMode.source = source

      expect((await hold('1.2.0')).skipped).toEqual([{ branch: HELD, reason: 'held', detail: REASON }])

      const { results, skipped } = (
        await ghMergeDev({ all: true, verify: `echo run >> ${calls}`, confirmedCommand: true })
      ).structuredContent

      expect(
        results.map((row) => {
          return [row.branch, row.status]
        }),
      ).toEqual([
        ['release/v1.0.0', 'merged'],
        ['release/v1.1.0', 'merged'],
      ])

      expect(skipped).toEqual([{ branch: HELD, reason: 'held', detail: REASON }])
      expect((await fs.readFile(calls, 'utf8')).trim().split('\n')).toHaveLength(2)
      expect(await originSha(repo, HELD)).toBe(before)
    },
  )

  it('refuses --versions and a second --hold with the first reason', async () => {
    await threeCleanFixture()
    await hold('1.2.0')

    const named = await rejection(ghMergeDev({ versions: '1.0.0,1.2.0', confirmedCommand: true }))

    expect(named.message).toContain(REASON)

    const again = await rejection(hold('1.1.0,1.2.0', 'another reason'))

    expect(again.message).toContain(REASON)

    expect((await ghMergeDev({ all: true, dryRun: true, confirmedCommand: false })).structuredContent.skipped).toEqual([
      { branch: HELD, reason: 'held', detail: REASON },
    ])
  })

  it('a named --continue is refused, --continue --all leaves it out, and no --abort loses the hold', async () => {
    const { repo } = await codeConflictFixture()

    await handOff()
    await resolve(repo, 'release/v1.0.0')
    await resolve(repo, 'release/v1.1.0')
    await hold('1.0.0')

    expect(
      (await rejection(ghMergeDev({ continue: true, versions: '1.0.0', confirmedCommand: false }))).message,
    ).toContain(REASON)

    expect(
      (await preview(undefined, { all: true })).plan.branches.map((row) => {
        return row.branch
      }),
    ).toEqual(['release/v1.1.0'])

    await ghMergeDev({ abort: true, all: true, confirmedCommand: true })

    expect(await exists(worktreeOf(repo, 'release/v1.0.0'))).toBe(true)
    expect(await exists(worktreeOf(repo, 'release/v1.1.0'))).toBe(false)

    await ghMergeDev({ abort: true, versions: '1.0.0', confirmedCommand: true })

    expect(await exists(worktreeOf(repo, 'release/v1.0.0'))).toBe(false)
    expect(await heldBranches(repo)).toEqual(['release/v1.0.0'])
  })

  it('stored during verify, keeps the branch out of the push and the rest in it', async () => {
    const { repo } = await threeCleanFixture()
    const before = await originSha(repo, HELD)

    const { results } = (
      await ghMergeDev({ all: true, verify: holdFromShell(repo, HELD), keepConflicts: true, confirmedCommand: true })
    ).structuredContent

    expect(results).toMatchObject([
      { status: 'merged', pushed: true },
      { status: 'merged', pushed: true },
      { branch: HELD, status: 'held', pushed: false, reason: REASON },
    ])

    expect(await originSha(repo, HELD)).toBe(before)
  })

  it('stored during verify, stops the hand-off of a conflicted branch', async () => {
    const { repo } = await codeConflictFixture()

    const { results } = (
      await ghMergeDev({
        all: true,
        verify: holdFromShell(repo, 'release/v1.0.0'),
        keepConflicts: true,
        confirmedCommand: true,
      })
    ).structuredContent

    expect(results[0]).toMatchObject({ branch: 'release/v1.0.0', status: 'held', reason: REASON })
    expect(await exists(worktreeOf(repo, 'release/v1.0.0'))).toBe(false)
    expect(await exists(worktreeOf(repo, 'release/v1.1.0'))).toBe(true)
  })

  it('that becomes unreadable during verify stops the push', async () => {
    const { repo } = await threeCleanFixture()
    const before = await git(repo, 'ls-remote', 'origin')

    await rejection(ghMergeDev({ all: true, verify: holdFromShell(repo, HELD, '{'), confirmedCommand: true }))

    expect(await git(repo, 'ls-remote', 'origin')).toBe(before)
  })

  it('stored while --continue commits, keeps that branch out of the push', async () => {
    const { repo } = await codeConflictFixture()
    const before = await originSha(repo, 'release/v1.0.0')

    await handOff()
    await resolve(repo, 'release/v1.0.0')
    await resolve(repo, 'release/v1.1.0')
    await preview('1.0.0,1.1.0')
    await installHook(path.join(repo, '.git'), 'pre-commit', holdFromShell(repo, 'release/v1.0.0'))

    expect((await confirmContinue('1.0.0,1.1.0')).results).toMatchObject([
      { branch: 'release/v1.0.0', status: 'held', pushed: false, reason: REASON },
      { branch: 'release/v1.1.0', status: 'merged', pushed: true },
    ])

    expect(await originSha(repo, 'release/v1.0.0')).toBe(before)
  })

  it('two stored at the same time are both kept', async () => {
    const { repo } = await threeCleanFixture()

    await Promise.all([hold('1.0.0'), hold('1.1.0'), hold('1.2.0')])

    expect(await heldBranches(repo)).toHaveLength(3)
  })

  it('survives a hand push of the same merge', async () => {
    const { repo } = await threeCleanFixture()

    await hold('1.2.0')
    await git(repo, 'switch', '-q', HELD)
    await git(repo, 'merge', '-q', '--no-edit', 'origin/dev')
    await git(repo, 'push', '-q', 'origin', HELD)
    await git(repo, 'switch', '-q', 'dev')
    await ghMergeDev({ all: true, confirmedCommand: true })

    expect(await heldBranches(repo)).toEqual([HELD])
  })

  it('is released by a human only', async () => {
    const { repo } = await threeCleanFixture()

    await hold('1.2.0')
    agentMode.source = 'flag'

    expect(await rejection(release('1.2.0'))).toMatchObject({ exitCode: 2, structuredContent: { status: 'refused' } })
    expect(await heldBranches(repo)).toEqual([HELD])

    agentMode.source = null
    await release('1.2.0')

    expect(await heldBranches(repo)).toEqual([])
    expect((await rejection(release('1.2.0'))).message).toContain('not held')
  })

  it('whose branch is gone is listed with the remedy, which works', async () => {
    const { repo, releases } = await threeCleanFixture()

    await hold('1.2.0')
    await git(repo, 'push', '-q', 'origin', '--delete', HELD)

    wireMocks(
      repo,
      releases.filter((branch) => {
        return branch !== HELD
      }),
    )

    const { skipped } = (await ghMergeDev({ all: true, dryRun: true, confirmedCommand: false })).structuredContent

    expect(skipped).toEqual([{ branch: HELD, reason: 'held', detail: expect.stringContaining(REASON) }])
    expect(skipped[0]?.detail).toContain(`--no-hold --versions ${HELD}`)

    await release(HELD)

    expect(await heldBranches(repo)).toEqual([])
  })

  it('a broken file stops every run; a missing one means no holds', async () => {
    const { repo } = await threeCleanFixture()
    const before = await originSha(repo, HELD)

    await hold('1.2.0')

    for (const broken of ['{', '{}', '{"branch":"release/v1.2.0"}']) {
      await fs.writeFile(holdFile(repo), broken)

      for (const run of [
        { all: true },
        { continue: true, all: true },
        { abort: true, all: true },
        { hold: 'x', versions: '1.0.0' },
      ]) {
        expect((await rejection(ghMergeDev({ ...run, confirmedCommand: true }))).message).toContain(holdFile(repo))
      }
    }

    expect(await originSha(repo, HELD)).toBe(before)
    await fs.rm(holdFile(repo))

    expect((await ghMergeDev({ all: true, confirmedCommand: true })).structuredContent.skipped).toEqual([])
  })

  it.each([
    ['no branch', { hold: REASON }],
    ['--all', { hold: REASON, all: true, versions: '1.0.0' }],
    ['another mode', { hold: REASON, versions: '1.0.0', continue: true }],
    ['an empty reason', { hold: ' ', versions: '1.0.0' }],
    ['a branch that is not an open release', { hold: REASON, versions: '9.9.9' }],
  ])('refuses %s and stores nothing', async (_name, args) => {
    const { repo } = await threeCleanFixture()

    await rejection(ghMergeDev({ ...args, confirmedCommand: false }))

    expect(await heldBranches(repo)).toEqual([])
  })
})

describe('a branch that moves on origin during verify', () => {
  const MOVED = 'release/v1.0.0'
  const OTHERS = ['release/v1.1.0', 'release/v1.2.0']

  /** Runs the merge with a verify during which a teammate's clone runs `move`, once. */
  const runWhile = async (move: string) => {
    const { root, origin, repo } = await threeCleanFixture()
    const teammate = path.join(root, 'teammate')
    const script = path.join(root, 'move.sh')
    const before = await originSha(repo, MOVED)

    await $({ quiet: true })`git clone -q --branch ${MOVED} ${origin} ${teammate}`
    await git(teammate, 'config', 'user.email', 'mate@example.com')
    await git(teammate, 'config', 'user.name', 'Mate')
    await git(teammate, 'config', 'commit.gpgsign', 'false')

    await fs.writeFile(script, `set -e\n[ -e ${root}/moved ] && exit 0\ntouch ${root}/moved\ncd ${teammate}\n${move}\n`)

    const { structuredContent: result } = await ghMergeDev({
      all: true,
      verify: `sh ${script}`,
      confirmedCommand: true,
    })

    const rowOf = (branch: string) => {
      return result.results.find((row) => {
        return row.branch === branch
      })
    }

    return { repo, result, rowOf, before }
  }

  const expectOthersPushed = async (run: Awaited<ReturnType<typeof runWhile>>): Promise<void> => {
    expect(run.result.atomicPush).toMatchObject({ attempted: true, aborted: false })

    for (const branch of OTHERS) {
      const row = run.rowOf(branch)

      expect(row).toMatchObject({ status: 'merged', pushed: true })
      expect(await originSha(run.repo, branch)).toBe(row?.mergeSha)
    }

    expect(run.rowOf(MOVED)).toMatchObject({ status: 'origin-moved', pushed: false })
    expect(run.result.failedBranches).toEqual([MOVED])
  }

  it('a teammate pushes to it: it is origin-moved, the others are pushed', async () => {
    const run = await runWhile('echo more > more.txt\ngit add -A\ngit commit -qm more\ngit push -q origin HEAD')

    await expectOthersPushed(run)
    expect(await git(run.repo, 'log', '-1', '--format=%s', `origin/${MOVED}`)).toBe('more')
    expect(run.rowOf(MOVED)?.reason).toContain(await originSha(run.repo, MOVED))
  })

  it('a teammate rewinds it: the dropped commit does not come back', async () => {
    const run = await runWhile('git reset -q --hard HEAD~1\ngit push -q --force-with-lease origin HEAD')

    await expectOthersPushed(run)
    expect(await originSha(run.repo, MOVED)).not.toBe(run.before)
    expect(await git(run.repo, 'log', '-1', '--format=%s', `origin/${MOVED}`)).toBe('first')
  })

  it('a teammate deletes it: the run does not throw and the branch stays deleted', async () => {
    const run = await runWhile(`git push -q origin --delete ${MOVED}`)

    await expectOthersPushed(run)
    expect(await originSha(run.repo, MOVED)).toBe('')

    const printed = vi.mocked(logger.info).mock.calls.flat().join('\n')

    expect(printed).toContain(`origin/${MOVED} was deleted`)
    expect(printed).not.toContain(`--versions ${MOVED}`)
  })
})

describe('what a run says about a failure, and while it works', () => {
  /** Everything written to one of the process streams while `run` is under way, line by line. */
  const captured = async (stream: 'stdout' | 'stderr', run: () => Promise<unknown>): Promise<string[]> => {
    const written: string[] = []

    const spy = vi.spyOn(process[stream], 'write').mockImplementation((chunk) => {
      written.push(String(chunk))

      return true
    })

    try {
      await run()
    } finally {
      spy.mockRestore()
    }

    return written.join('').split('\n').filter(Boolean)
  }

  const verifyOf = (repo: string, body: string): Promise<string> => {
    const script = path.join(path.dirname(repo), 'verify.sh')

    return fs.writeFile(script, body).then(() => {
      return `sh ${script}`
    })
  }

  it('one stderr line per branch under --json, and nothing on stdout', async () => {
    const { repo } = await threeCleanFixture()
    const verify = await verifyOf(repo, '[ ! -e two.txt ]\n')

    jsonOutput.enabled = true

    let stdout: string[] = []

    const stderr = await captured('stderr', async () => {
      stdout = await captured('stdout', () => {
        return ghMergeDev({ all: true, verify, confirmedCommand: true })
      })
    })

    expect(stdout).toEqual([])

    expect(stderr).toEqual([
      expect.stringMatching(/^\[1\/3\] release\/v1\.0\.0 passed \(\d+s\)$/),
      expect.stringMatching(/^\[2\/3\] release\/v1\.1\.0 passed \(\d+s\)$/),
      expect.stringMatching(/^\[3\/3\] release\/v1\.2\.0 failed \(\d+s\)$/),
    ])
  })

  it('the same for --continue, on the preview and on --yes', async () => {
    const { repo } = await codeConflictFixture()

    await handOff()
    await resolve(repo, 'release/v1.0.0')
    jsonOutput.enabled = true

    const previewed = await captured('stderr', () => {
      return preview('1.0.0,1.1.0')
    })

    expect(previewed).toEqual([
      expect.stringMatching(/^\[1\/2\] release\/v1\.0\.0 ready \(\d+s\)$/),
      expect.stringMatching(/^\[2\/2\] release\/v1\.1\.0 blocked: markers-remaining \(\d+s\)$/),
    ])

    const confirmed = await captured('stderr', () => {
      return confirmContinue('1.0.0')
    })

    expect(confirmed).toEqual([expect.stringMatching(/^\[1\/1\] release\/v1\.0\.0 committed \(\d+s\)$/)])
  })

  it('a conflict names git’s CONFLICT lines, with no stack', async () => {
    await codeConflictFixture()

    const { results } = (await ghMergeDev({ versions: '1.0.0', dryRun: true, confirmedCommand: false }))
      .structuredContent

    expect(results[0]?.reason).toBe('CONFLICT (content): Merge conflict in conflict.txt')
  })

  it('a verify that prints colours gives a plain reason, on the first run and on --continue', async () => {
    const { repo } = await codeConflictFixture()
    const verify = await verifyOf(repo, "printf '\\033[31mTS2345 in a.ts\\033[39m\\n'; exit 1\n")

    const { results } = (await ghMergeDev({ all: true, keepConflicts: true, verify, confirmedCommand: true }))
      .structuredContent

    expect(
      results.find((row) => {
        return row.status === 'verify-failed'
      })?.reason,
    ).toBe('TS2345 in a.ts')

    await resolve(repo, 'release/v1.0.0')

    const { row } = await preview('1.0.0', { verify })

    expect(row.verify.reason).toContain('TS2345 in a.ts')
    expect(row.verify.reason).not.toContain('\u001B')
  })

  it('a refused --continue names each branch and its code', async () => {
    const { repo } = await codeConflictFixture()

    await handOff()
    await resolve(repo, 'release/v1.0.0')
    await write(worktreeOf(repo, 'release/v1.0.0'), 'base.txt', 'sneaky\n')

    const refused = await preview('1.0.0,1.1.0')

    expect(refused).toMatchObject({
      status: 'refused',
      message:
        'every selected resolution is blocked — release/v1.0.0: out-of-scope-edit, release/v1.1.0: markers-remaining',
    })
  })

  it('a failed push returns what origin said, not its first line', async () => {
    const { origin } = await threeCleanFixture()

    await installHook(origin, 'pre-receive', 'echo "policy: releases are frozen" >&2\nexit 1')

    const { atomicPush } = (await ghMergeDev({ all: true, confirmedCommand: true })).structuredContent

    expect(atomicPush.aborted).toBe(true)
    expect(atomicPush.abortedBy?.split('\n').length).toBeGreaterThan(1)
    expect(atomicPush.abortedBy).toContain('policy: releases are frozen')
  })
})

describe('commitMerge', () => {
  it('kills a hook that hangs and reports the timeout', async () => {
    const { repo, root } = await codeConflictFixture()

    await handOff()

    const wt = worktreeOf(repo, 'release/v1.0.0')

    await installHook(path.join(repo, '.git'), 'pre-commit', `echo $$ > ${path.join(root, 'hook.pid')}\nsleep 60`)
    await resolve(repo, 'release/v1.0.0')
    await git(wt, 'add', 'conflict.txt')

    const startedAt = Date.now()
    const outcome = await commitMerge(wt, 'merge', 1000)

    expect(outcome).toMatchObject({ ok: false, reason: expect.stringContaining('timed out') })
    expect(Date.now() - startedAt).toBeLessThan(15_000)

    const hookPid = Number((await fs.readFile(path.join(root, 'hook.pid'), 'utf8')).trim())

    expect(() => {
      return process.kill(hookPid, 0)
    }).toThrow()

    expect(await git(wt, 'rev-parse', 'MERGE_HEAD')).toMatch(/^[0-9a-f]{40}$/)
    await expect(git(wt, 'add', 'conflict.txt')).resolves.toBeDefined()
  })
})
