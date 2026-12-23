import { execFileSync } from 'node:child_process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { quote } from 'zx'

import { resolveGitFlow } from 'src/lib/git-flow'
import { logger } from 'src/lib/logger'

import { createReleaseBranch, getReleasePRs, getReleasePRsWithInfo } from '../gh-release-prs'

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

interface FakePR {
  number: number
  title: string
  headRefName: string
  state: string
  baseRefName: string
  createdAt: string
}

const responses = vi.hoisted(() => {
  return {
    release: [] as FakePR[],
    hotfix: [] as FakePR[],
    calls: [] as { strings: string[]; values: unknown[] }[],
    /** The base SHA `prepareGitForRelease` would have returned; `git rev-parse HEAD` echoes it. */
    baseSha: 'a'.repeat(40),
    /** While set, every `gh pr list` answer waits on it — the only way to observe issue ORDER. */
    listGate: null as Promise<void> | null,
  }
})

// Mock zx's tagged-template `$`: the gh pr list call for `--base dev` returns
// the "release" set, `--base main` returns the "hotfix" set, and `gh pr create`
// returns a fake PR URL. Every invocation is captured (template strings +
// interpolated values) so tests can reconstruct the exact command zx would run.
// Spreading `...actual` keeps zx's real `quote` available for that reconstruction.
vi.mock('zx', async (importOriginal) => {
  const actual = await importOriginal<typeof import('zx')>()

  // The single source of truth for what a mocked command answers. `createReleaseBranch` now
  // reads git state as well as writing it — a clean-tree assertion, a HEAD check against the
  // base SHA, and a remote-ref probe on the cleanup path — and the previous fallthrough
  // answered all three with the `gh pr list` JSON payload. That made `git status --porcelain`
  // return "[]", i.e. a dirty tree, so the branch cut refused before it began.
  const run = (strings: TemplateStringsArray, values: unknown[]) => {
    const command = strings.join('')

    responses.calls.push({ strings: [...strings], values })

    if (command.includes('gh pr create')) {
      return Promise.resolve({ stdout: 'https://github.com/acme/repo/pull/123', exitCode: 0 })
    }

    if (command.includes('git status --porcelain')) {
      return Promise.resolve({ stdout: '', exitCode: 0 })
    }

    if (command.includes('git rev-parse HEAD')) {
      return Promise.resolve({ stdout: responses.baseSha, exitCode: 0 })
    }

    if (command.includes('git ls-remote')) {
      return Promise.resolve({ stdout: '', exitCode: 0 })
    }

    if (command.startsWith('git ')) {
      return Promise.resolve({ stdout: '', exitCode: 0 })
    }

    const listed = command.includes('--base main') || values.includes('main') ? responses.hotfix : responses.release
    const gate = responses.listGate ?? Promise.resolve()

    return gate.then(() => {
      return { stdout: JSON.stringify(listed), exitCode: 0 }
    })
  }

  // `$` is now called both as a tagged template and as `$({ quiet: true })` — the
  // per-invocation form that replaced the global `$.quiet` flag — so the mock has to answer
  // an options object with a fresh tagged-template function rather than treating it as a
  // command.
  const $ = vi.fn((strings: TemplateStringsArray | Record<string, unknown>, ...values: unknown[]) => {
    if (!Array.isArray(strings)) {
      return (inner: TemplateStringsArray, ...innerValues: unknown[]) => {
        return run(inner, innerValues)
      }
    }

    return run(strings as TemplateStringsArray, values)
  })

  return { ...actual, $ }
})

vi.mock('src/lib/logger', () => {
  return { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }
})

const pr = (overrides: Partial<FakePR> & Pick<FakePR, 'headRefName' | 'createdAt'>): FakePR => {
  return {
    number: 1,
    title: 'Release',
    state: 'OPEN',
    baseRefName: 'dev',
    ...overrides,
  }
}

describe('getReleasePRs (discovery + sort)', () => {
  beforeEach(() => {
    responses.release = []
    responses.hotfix = []
  })

  it('sorts version branches first by semver ascending (numeric, 1.9.0 < 1.10.0), then names by createdAt', async () => {
    responses.release = [
      pr({ headRefName: 'release/zeta-feature', createdAt: '2026-01-10T00:00:00Z', title: 'Release zeta-feature' }),
      pr({ headRefName: 'release/v1.10.0', createdAt: '2026-01-02T00:00:00Z' }),
      pr({ headRefName: 'release/alpha-feature', createdAt: '2026-01-05T00:00:00Z', title: 'Release alpha-feature' }),
      pr({ headRefName: 'release/v1.9.0', createdAt: '2026-01-01T00:00:00Z' }),
    ]

    await expect(getReleasePRs()).resolves.toEqual([
      'release/v1.9.0',
      'release/v1.10.0',
      'release/alpha-feature',
      'release/zeta-feature',
    ])
  })

  it('filters out unparseable junk branches instead of throwing or NaN-sorting', async () => {
    responses.release = [
      pr({ headRefName: 'release/Bad_Name', createdAt: '2026-01-01T00:00:00Z' }),
      pr({ headRefName: 'release/v1.2.3', createdAt: '2026-01-02T00:00:00Z' }),
      pr({ headRefName: 'totally-not-a-release', createdAt: '2026-01-03T00:00:00Z' }),
      pr({
        headRefName: 'release/checkout-redesign',
        createdAt: '2026-01-04T00:00:00Z',
        title: 'Release checkout-redesign',
      }),
    ]

    await expect(getReleasePRs()).resolves.toEqual(['release/v1.2.3', 'release/checkout-redesign'])
  })

  it('merges hotfix (base main) and release (base dev) sets', async () => {
    responses.release = [pr({ headRefName: 'release/v2.0.0', createdAt: '2026-01-01T00:00:00Z' })]

    responses.hotfix = [
      pr({
        headRefName: 'release/v1.9.9',
        createdAt: '2026-01-02T00:00:00Z',
        baseRefName: 'main',
        title: 'Hotfix v1.9.9',
      }),
    ]

    await expect(getReleasePRs()).resolves.toEqual(['release/v1.9.9', 'release/v2.0.0'])
  })
})

describe('getReleasePRsWithInfo (discovery + sort)', () => {
  beforeEach(() => {
    responses.release = []
    responses.hotfix = []
  })

  // Regression: with nothing open, `worktrees sync` (the sweep) and the listings failed with
  // "open a release PR first" — exactly when every release worktree was stale.
  it('answers nothing-open with [] under allowEmpty, and refuses without it', async () => {
    await expect(getReleasePRsWithInfo({ allowEmpty: true })).resolves.toEqual([])
    await expect(getReleasePRs({ allowEmpty: true })).resolves.toEqual([])
    await expect(getReleasePRs()).rejects.toThrow(/find open release PRs/)
  })

  // The lists are selected by base alone, so feature PRs come back too: none of them is a release.
  it('treats a listing with only non-release heads as nothing open', async () => {
    responses.release = [pr({ headRefName: 'feature/checkout', title: 'Checkout', createdAt: '2026-01-01T00:00:00Z' })]

    await expect(getReleasePRs()).rejects.toThrow(/find open release PRs/)
    await expect(getReleasePRs({ allowEmpty: true })).resolves.toEqual([])
  })

  // The worktree sweep deletes what is absent from this list, so a full page is refused, not warned.
  it('refuses a full page under requireComplete', async () => {
    responses.release = Array.from({ length: 200 }, (_, index) => {
      return pr({ headRefName: `release/v1.0.${index}`, createdAt: '2026-01-01T00:00:00Z' })
    })

    await expect(getReleasePRs({ requireComplete: true })).rejects.toThrow(/page limit/)
    await expect(getReleasePRs()).resolves.toHaveLength(200)
  })

  it('returns branch/title/createdAt in the locked order with junk filtered', async () => {
    responses.release = [
      pr({ headRefName: 'release/beta-feature', createdAt: '2026-02-02T00:00:00Z', title: 'Release beta-feature' }),
      pr({ headRefName: 'release/Bad_Name', createdAt: '2026-02-03T00:00:00Z', title: 'Release Bad_Name' }),
      pr({ headRefName: 'release/v3.1.0', createdAt: '2026-02-01T00:00:00Z', title: 'Release v3.1.0' }),
    ]

    await expect(getReleasePRsWithInfo()).resolves.toEqual([
      {
        branch: 'release/v3.1.0',
        number: 1,
        title: 'Release v3.1.0',
        createdAt: '2026-02-01T00:00:00Z',
        baseRefName: 'dev',
        type: 'regular',
        titleMismatch: false,
        dualBase: false,
      },
      {
        branch: 'release/beta-feature',
        number: 1,
        title: 'Release beta-feature',
        createdAt: '2026-02-02T00:00:00Z',
        baseRefName: 'dev',
        type: 'regular',
        titleMismatch: false,
        dualBase: false,
      },
    ])
  })
})

describe('getReleasePRsWithInfo (classification by base branch)', () => {
  beforeEach(() => {
    responses.release = []
    responses.hotfix = []
    vi.mocked(logger.warn).mockClear()
  })

  const only = async () => {
    const infos = await getReleasePRsWithInfo()

    expect(infos).toHaveLength(1)

    return infos[0]!
  }

  // The base branch is what `gh pr merge` merges into; the title is a label the GitHub UI lets
  // anyone edit. Each row is (base, title) → (type, titleMismatch), and the warn fires only on
  // disagreement so a clean repo stays quiet.
  it.each([
    { base: 'main', title: 'Hotfix v1.0.0', type: 'hotfix', titleMismatch: false },
    { base: 'dev', title: 'Release v1.0.0', type: 'regular', titleMismatch: false },
    { base: 'main', title: '🔥 Hotfix v1.0.0', type: 'hotfix', titleMismatch: true },
    { base: 'dev', title: 'Hotfix v1.0.0', type: 'regular', titleMismatch: true },
  ])('($base, "$title") → $type, titleMismatch=$titleMismatch', async ({ base, title, type, titleMismatch }) => {
    const row = pr({ headRefName: 'release/v1.0.0', createdAt: '2026-01-01T00:00:00Z', title, baseRefName: base })

    if (base === 'main') responses.hotfix = [row]
    else responses.release = [row]

    const info = await only()

    expect(info).toMatchObject({
      branch: 'release/v1.0.0',
      number: 1,
      baseRefName: base,
      type,
      titleMismatch,
      dualBase: false,
    })

    if (titleMismatch) {
      expect(vi.mocked(logger.warn)).toHaveBeenCalledTimes(1)

      expect(vi.mocked(logger.warn).mock.calls[0]?.[0]).toEqual({
        branch: 'release/v1.0.0',
        title,
        baseRefName: base,
      })
    } else {
      expect(vi.mocked(logger.warn)).not.toHaveBeenCalled()
    }
  })

  // GitHub allows one open PR per head/base pair, so one head can appear in both lists. The old
  // dedup kept whichever came first (the dev record), so merge-dev pushed dev onto a branch that
  // also targeted main. The main record is the one that has to surface.
  it('keeps the main record for a head open against both dev and main, typed hotfix and flagged dualBase', async () => {
    responses.release = [
      pr({ headRefName: 'release/v2.0.0', createdAt: '2026-01-01T00:00:00Z', title: 'Release v2.0.0', number: 10 }),
    ]

    responses.hotfix = [
      pr({
        headRefName: 'release/v2.0.0',
        createdAt: '2026-01-02T00:00:00Z',
        title: 'Hotfix v2.0.0',
        baseRefName: 'main',
        number: 11,
      }),
    ]

    const info = await only()

    expect(info).toEqual({
      branch: 'release/v2.0.0',
      number: 11,
      title: 'Hotfix v2.0.0',
      createdAt: '2026-01-02T00:00:00Z',
      baseRefName: 'main',
      type: 'hotfix',
      titleMismatch: false,
      dualBase: true,
    })

    expect(vi.mocked(logger.warn)).toHaveBeenCalledTimes(1)

    expect(vi.mocked(logger.warn).mock.calls[0]?.[0]).toEqual({
      branch: 'release/v2.0.0',
      title: 'Hotfix v2.0.0',
      baseRefName: 'main',
    })
  })

  it('does not flag dualBase when the two lists hold different heads', async () => {
    responses.release = [pr({ headRefName: 'release/v2.0.0', createdAt: '2026-01-01T00:00:00Z' })]

    responses.hotfix = [
      pr({
        headRefName: 'release/v1.9.9',
        createdAt: '2026-01-02T00:00:00Z',
        title: 'Hotfix v1.9.9',
        baseRefName: 'main',
      }),
    ]

    const infos = await getReleasePRsWithInfo()

    expect(
      infos.map((info) => {
        return [info.branch, info.type, info.dualBase]
      }),
    ).toEqual([
      ['release/v1.9.9', 'hotfix', false],
      ['release/v2.0.0', 'regular', false],
    ])

    expect(vi.mocked(logger.warn)).not.toHaveBeenCalled()
  })

  // Both discovery queries pin `--base`, so a base outside dev/main can only mean the query and
  // the base↔type mapping drifted apart — a guessed type would let a writer act on the wrong branch.
  it('throws an OperationError instead of guessing when a discovered base is outside dev/main', async () => {
    responses.release = [
      pr({ headRefName: 'release/v1.0.0', createdAt: '2026-01-01T00:00:00Z', baseRefName: 'develop' }),
    ]

    await expect(getReleasePRsWithInfo()).rejects.toMatchObject({
      name: 'OperationError',
      operation: 'classify release PRs',
    })
  })
})

describe('discovery page size (gh pr list --limit)', () => {
  beforeEach(() => {
    responses.release = []
    responses.hotfix = []
    responses.calls = []
    vi.mocked(logger.warn).mockClear()
  })

  // Reconstruct what zx would hand the shell: template parts interleaved with
  // their interpolated values, so an interpolated --limit is visible here.
  const reconstruct = (call: { strings: string[]; values: unknown[] }): string => {
    return call.strings
      .map((part, i) => {
        return i < call.values.length ? part + String(call.values[i]) : part
      })
      .join('')
  }

  const listCommands = (): string[] => {
    return responses.calls.map(reconstruct).filter((command) => {
      return command.includes('gh pr list')
    })
  }

  const limitOf = (command: string): number => {
    const match = /--limit\s+(\d+)/.exec(command)

    if (!match) throw new Error(`no --limit in: ${command}`)

    return Number(match[1])
  }

  // Regression: both discovery calls omitted --limit, so gh applied its default
  // page size of 30 and every consumer of discovery silently lost the oldest
  // open release PRs (travelist's release/v1.55.0 sat at position 38).
  it('asks gh for far more than its default page size of 30 on both base branches', async () => {
    responses.release = [pr({ headRefName: 'release/v1.0.0', createdAt: '2026-01-01T00:00:00Z' })]

    await getReleasePRs()

    const commands = listCommands()

    expect(commands).toHaveLength(2)
    const bases = commands.map((command) => {
      return /--base\s+(\w+)/.exec(command)?.[1]
    })

    expect(bases).toEqual(expect.arrayContaining(['dev', 'main']))

    for (const command of commands) {
      expect(limitOf(command)).toBeGreaterThan(30)
    }
  })

  // Discover the limit the source actually asks for, so this test never
  // hardcodes the constant it is meant to police.
  const discoverLimit = async (): Promise<number> => {
    responses.release = [pr({ headRefName: 'release/v0.0.1', createdAt: '2026-01-01T00:00:00Z' })]

    await getReleasePRs()

    const limit = limitOf(listCommands()[0] ?? '')

    responses.calls = []
    vi.mocked(logger.warn).mockClear()

    return limit
  }

  it('warns when a discovery page comes back full, because full is indistinguishable from truncated', async () => {
    const limit = await discoverLimit()

    responses.release = Array.from({ length: limit }, (_, i) => {
      return pr({ headRefName: `release/v1.0.${i}`, createdAt: '2026-01-01T00:00:00Z' })
    })

    await getReleasePRs()

    expect(vi.mocked(logger.warn)).toHaveBeenCalledTimes(1)
    expect(vi.mocked(logger.warn).mock.calls[0]?.[1]).toContain('older release PRs may be missing')
  })

  it('stays quiet when the page is not full', async () => {
    responses.release = [pr({ headRefName: 'release/v1.0.0', createdAt: '2026-01-01T00:00:00Z' })]

    await getReleasePRs()

    expect(vi.mocked(logger.warn)).not.toHaveBeenCalled()
  })

  // Regression: a `--search "<Release|Hotfix> in:title"` per base made hulyo's
  // `Hotfix julyo-order-be` PR on dev (#1363) invisible to every discovery consumer.
  // The mock ignores --search, so the titleMismatch rows above hold only while
  // the real query keeps every title — this pins that.
  it('selects by base alone, never filtering by title', async () => {
    responses.release = [pr({ headRefName: 'release/v1.0.0', createdAt: '2026-01-01T00:00:00Z' })]

    await getReleasePRs()

    for (const command of listCommands()) {
      expect(command).not.toContain('--search')
    }
  })
})

describe('discovery concurrency', () => {
  beforeEach(() => {
    responses.release = []
    responses.hotfix = []
    responses.calls = []
  })

  afterEach(() => {
    responses.listGate = null
  })

  const listCalls = (): number => {
    return responses.calls.filter((call) => {
      return call.strings.join('').includes('gh pr list')
    }).length
  }

  // The gate holds BOTH answers, so a sequential implementation (await dev, then await main) would
  // have issued only the first command by the time the assertion runs.
  it('issues both gh pr list searches before either resolves', async () => {
    let open: () => void = () => {}

    responses.listGate = new Promise<void>((resolve) => {
      open = resolve
    })

    responses.release = [pr({ headRefName: 'release/v1.0.0', createdAt: '2026-01-01T00:00:00Z' })]

    const pending = getReleasePRs()

    // The gate is still shut, so reaching two calls proves neither waited on the other.
    await vi.waitFor(() => {
      expect(listCalls()).toBe(2)
    })

    open()

    await expect(pending).resolves.toEqual(['release/v1.0.0'])
  })
})

describe('discovery in the main git flow', () => {
  beforeEach(() => {
    responses.calls = []
    responses.listGate = null
  })

  it('lists only PRs to main, as regular releases, ignoring a leftover dev', async () => {
    vi.mocked(resolveGitFlow).mockResolvedValueOnce('main')

    responses.hotfix = [
      pr({
        headRefName: 'release/v2.0.0',
        createdAt: '2026-01-01T00:00:00Z',
        baseRefName: 'main',
        title: 'Release v2.0.0',
      }),
    ]

    responses.release = [pr({ headRefName: 'release/v1.0.0', createdAt: '2026-01-01T00:00:00Z' })]

    const infos = await getReleasePRsWithInfo()

    expect(
      responses.calls.filter((call) => {
        return call.strings.join('').includes('gh pr list')
      }),
    ).toHaveLength(1)

    expect(
      infos.map((info) => {
        return [info.branch, info.type, info.dualBase]
      }),
    ).toEqual([['release/v2.0.0', 'regular', false]])
  })
})

describe('createReleaseBranch (gh pr create title quoting)', () => {
  beforeEach(() => {
    responses.calls = []
  })

  // Rebuild the exact command zx would have run: interleave each template
  // string with the zx-quoted form of its interpolated value. This reflects
  // what the shell actually receives, including zx's ANSI-C `$'...'` escaping
  // for values containing spaces.
  const reconstruct = (call: { strings: string[]; values: unknown[] }): string => {
    return call.strings
      .map((part, i) => {
        return i < call.values.length ? part + quote(String(call.values[i])) : part
      })
      .join('')
  }

  const findCreateCommand = (): string => {
    const call = responses.calls.find((c) => {
      return c.strings.join('').includes('gh pr create')
    })

    if (!call) throw new Error('gh pr create was not invoked')

    return reconstruct(call)
  }

  // Run the reconstructed command through a real shell with `gh pr create`
  // replaced by a function that prints back the value the shell parsed for
  // `--title`. This is the behavioral proof of what gh would receive.
  const shellTitleArg = (command: string): string => {
    const probe = command.replace(
      'gh pr create',
      'f(){ while [ "$#" -gt 0 ]; do if [ "$1" = "--title" ]; then printf %s "$2"; return 0; fi; shift; done; }; f',
    )

    // Absolute path (not PATH-resolved) keeps the lint's command-injection guard happy.
    return execFileSync('/bin/sh', ['-c', probe]).toString()
  }

  it("delivers a spaced title to gh as the literal string, with no $'...' corruption", async () => {
    const id = { kind: 'version', semver: { major: 1, minor: 89, patch: 1 }, raw: '1.89.1' } as const

    await createReleaseBranch({
      id,
      jiraVersionUrl: 'https://jira.example/v1.89.1',
      type: 'hotfix',
      baseSha: responses.baseSha,
    })

    const command = findCreateCommand()

    // Behavioral: the shell parses --title to exactly the intended title.
    expect(shellTitleArg(command)).toBe('Hotfix v1.89.1')
    // The pre-fix bug wrapped zx's `$'...'` token in literal double quotes, so
    // the shell passed the literal `$'Hotfix v1.89.1'` to gh. That marker must be absent.
    expect(command).not.toContain('"$\'')
  })

  it('delivers a named release title to gh as the literal string', async () => {
    const id = { kind: 'name', name: 'checkout-redesign', raw: 'checkout-redesign' } as const

    await createReleaseBranch({
      id,
      jiraVersionUrl: 'https://jira.example/checkout-redesign',
      type: 'regular',
      baseSha: responses.baseSha,
    })

    const command = findCreateCommand()

    expect(shellTitleArg(command)).toBe('Release checkout-redesign')
    expect(command).not.toContain('"$\'')
  })
})
