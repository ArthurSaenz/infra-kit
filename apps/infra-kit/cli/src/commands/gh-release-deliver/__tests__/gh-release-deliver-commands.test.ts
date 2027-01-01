import process from 'node:process'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { $ } from 'zx'

import { JiraApiError, deliverJiraRelease, loadJiraConfigOptional } from 'src/integrations/jira'
import { commandEcho } from 'src/lib/command-echo'
import { resolveGitFlow } from 'src/lib/git-flow'
import { logger } from 'src/lib/logger'

import { ghReleaseDeliver } from '../gh-release-deliver'

/**
 * Every gh and git command line of a whole delivery, in order. Only `zx` is faked, so the steps and the
 * adapters are real: this is the one proof that production gets the same commands when code moves between
 * them. `quiet` is the value in force for the call, from its own options or from the global flag.
 */
interface Recorded {
  command: string
  cwd: boolean
  quiet: boolean
}

const shell = vi.hoisted(() => {
  return {
    calls: [] as Recorded[],
    failOn: null as string | null,
    merged: new Set<number>(),
    devSynced: false,
    base: 'dev',
  }
})

const RELEASE_SHA = 'a'.repeat(40)
const MAIN_SHA = 'b'.repeat(40)
const DEV_SHA = 'c'.repeat(40)
const MERGE_SHA = 'd'.repeat(40)

const releasePr = () => {
  return {
    number: 42,
    state: shell.merged.has(42) ? 'MERGED' : 'OPEN',
    title: 'Release v1.2.5',
    baseRefName: shell.base,
    headRefName: 'release/v1.2.5',
  }
}

const rcPr = (state: string) => {
  return { number: 7, state, title: 'stale title', baseRefName: 'main', headRefName: 'dev' }
}

const shaOf = (command: string): string => {
  if (command.includes('origin/main')) return MAIN_SHA
  if (command.includes('origin/dev')) return shell.devSynced ? MERGE_SHA : DEV_SHA

  return RELEASE_SHA
}

interface Answer {
  stdout?: string
  exitCode?: number
}

const json = (value: unknown): Answer => {
  return { stdout: JSON.stringify(value) }
}

/** What GitHub and git answer, by the first fragment the command contains. Order matters. */
const ANSWERS: [fragment: string, answer: (command: string) => Answer][] = [
  [
    '--head dev --base main --state merged',
    () => {
      return json(shell.merged.has(7) ? [{ ...rcPr('MERGED'), title: 'Release v1.2.5 (RC)' }] : [])
    },
  ],
  [
    '--head dev --base main --state open',
    () => {
      return json([rcPr('OPEN')])
    },
  ],
  [
    'gh pr list',
    () => {
      return json([releasePr()])
    },
  ],
  [
    'mergeCommit',
    () => {
      return json({ mergedAt: '2027-01-01T10:00:00Z', mergeCommit: { oid: MAIN_SHA } })
    },
  ],
  [
    'gh pr view',
    () => {
      return json(releasePr())
    },
  ],
  [
    'gh run list',
    () => {
      return json([])
    },
  ],
  [
    'git rev-parse --abbrev-ref',
    () => {
      return { stdout: 'main\n' }
    },
  ],
  [
    'git rev-parse --show-toplevel',
    () => {
      return { stdout: '/repo\n' }
    },
  ],
  [
    'git rev-parse',
    (command) => {
      return { stdout: `${shaOf(command)}\n` }
    },
  ],
  [
    'git merge-base',
    () => {
      return { exitCode: shell.devSynced ? 0 : 1 }
    },
  ],
  ...Object.entries({
    'git merge-tree': { stdout: `${'e'.repeat(40)}\n` },
    'git commit-tree': { stdout: `${MERGE_SHA}\n` },
    'git rev-list': { stdout: '0\t0\n' },
    'git symbolic-ref': { stdout: 'main\n' },
    'git config': { exitCode: 1 },
    'git branch --list': { stdout: '  release/v1.2.5\n' },
    'git ls-remote': { stdout: `${RELEASE_SHA}\trefs/heads/release/v1.2.5\n` },
  }).map(([fragment, fixed]): [string, () => Answer] => {
    return [
      fragment,
      () => {
        return fixed
      },
    ]
  }),
]

const answer = (command: string): Answer => {
  const merge = /^gh pr merge (\d+)/.exec(command)

  if (merge) shell.merged.add(Number(merge[1]))
  if (command.startsWith('git push --atomic')) shell.devSynced = true

  const match = ANSWERS.find(([fragment]) => {
    return command.includes(fragment)
  })

  return match ? match[1](command) : {}
}

vi.mock('zx', async (importOriginal) => {
  const render = (value: unknown): string => {
    return Array.isArray(value) ? value.join(' ') : String(value)
  }

  const run = (strings: TemplateStringsArray, values: unknown[], options: Record<string, unknown>) => {
    const command = strings
      .reduce((acc, part, index) => {
        return acc + part + (index < values.length ? render(values[index]) : '')
      }, '')
      // An empty array adds no argument, only the space around its slot.
      .replaceAll(/ {2,}/g, ' ')
      .trim()

    shell.calls.push({
      command,
      cwd: options.cwd !== undefined,
      quiet: Boolean(options.quiet ?? (fake as unknown as { quiet: boolean }).quiet),
    })

    const { stdout = '', exitCode = 0 } = answer(command)
    const hasFailed = shell.failOn !== null && command.startsWith(shell.failOn)

    if (hasFailed || (exitCode !== 0 && !options.nothrow)) {
      return Promise.reject(Object.assign(new Error(`failed: ${command}`), { exitCode: exitCode || 1, stderr: 'boom' }))
    }

    return Promise.resolve({ stdout, stderr: '', exitCode })
  }

  const fake = Object.assign(
    (first: TemplateStringsArray | Record<string, unknown>, ...values: unknown[]) => {
      if (Array.isArray(first)) return run(first as unknown as TemplateStringsArray, values, {})

      return (strings: TemplateStringsArray, ...inner: unknown[]) => {
        return run(strings, inner, first as Record<string, unknown>)
      }
    },
    { quiet: false },
  )

  return { ...(await importOriginal<typeof import('zx')>()), $: fake }
})

vi.mock('src/integrations/jira', async (importOriginal) => {
  return {
    ...(await importOriginal<typeof import('src/integrations/jira')>()),
    deliverJiraRelease: vi.fn(),
    loadJiraConfigOptional: vi.fn(),
  }
})

vi.mock('src/lib/git-flow', async (importOriginal) => {
  return { ...(await importOriginal<typeof import('src/lib/git-flow')>()), resolveGitFlow: vi.fn() }
})

vi.mock('src/lib/git-guard', () => {
  return { assertManagementContext: vi.fn() }
})

vi.mock('src/lib/logger', () => {
  return { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }
})

const transcript = (): string[] => {
  return shell.calls.map(({ command, cwd, quiet }) => {
    const line = command.replaceAll(process.cwd(), '<cwd>')

    return `${quiet ? 'quiet' : 'SHOWN'}${cwd ? ' cwd' : ''} | ${line}`
  })
}

const deliver = () => {
  return ghReleaseDeliver({ version: '1.2.5', confirmedCommand: true })
}

beforeEach(() => {
  vi.clearAllMocks()
  commandEcho.reset()
  shell.calls = []
  shell.failOn = null
  shell.merged = new Set()
  shell.devSynced = false
  shell.base = 'dev'
  $.quiet = false
  vi.mocked(resolveGitFlow).mockResolvedValue('dev')
  vi.mocked(loadJiraConfigOptional).mockResolvedValue({ baseUrl: 'https://jira', token: 't', email: 'e', projectId: 1 })
})

describe('the command lines of a delivery', () => {
  it('regular release, flow dev', async () => {
    await deliver()

    expect(transcript()).toMatchInlineSnapshot(`
      [
        "SHOWN | gh pr list --head release/v1.2.5 --state open --limit 5 --json number,state,title,baseRefName,headRefName",
        "SHOWN | gh pr view 42 --json number,state,title,baseRefName,headRefName",
        "SHOWN | gh pr list --head dev --base main --state merged --json number,state,title,baseRefName,headRefName --limit 20",
        "quiet cwd | git fetch -q origin +refs/heads/main:refs/remotes/origin/main +refs/heads/dev:refs/remotes/origin/dev +refs/heads/release/v1.2.5:refs/remotes/origin/release/v1.2.5",
        "quiet cwd | git merge-tree --write-tree --name-only --no-messages origin/dev origin/release/v1.2.5",
        "quiet | git commit-tree eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee -p origin/dev -m infra-kit deliver preflight",
        "quiet cwd | git merge-tree --write-tree --name-only --no-messages origin/main dddddddddddddddddddddddddddddddddddddddd",
        "quiet cwd | git rev-parse --verify --quiet refs/heads/main^{commit}",
        "quiet cwd | git rev-list --left-right --count origin/main...main",
        "quiet cwd | git rev-parse --verify --quiet refs/heads/dev^{commit}",
        "quiet cwd | git rev-list --left-right --count origin/dev...dev",
        "quiet | git rev-parse --show-toplevel",
        "quiet cwd | git worktree list --porcelain",
        "quiet | gh pr view 42 --json number,state,title,baseRefName,headRefName",
        "quiet | gh pr merge 42 --squash --admin --delete-branch",
        "quiet | gh pr list --head dev --base main --state merged --json number,state,title,baseRefName,headRefName --limit 20",
        "quiet | gh pr list --head dev --base main --state open --json number,state,title,baseRefName,headRefName --limit 5",
        "quiet | gh pr edit 7 --title Release v1.2.5 (RC)",
        "quiet | gh pr merge 7 --squash --admin",
        "quiet cwd | git fetch -q origin +refs/heads/main:refs/remotes/origin/main +refs/heads/dev:refs/remotes/origin/dev",
        "quiet cwd | git rev-parse --verify --quiet origin/dev^{commit}",
        "quiet cwd | git rev-parse --verify --quiet origin/main^{commit}",
        "quiet cwd | git merge-base --is-ancestor bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb cccccccccccccccccccccccccccccccccccccccc",
        "quiet cwd | git merge-base --is-ancestor cccccccccccccccccccccccccccccccccccccccc bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        "quiet cwd | git merge-tree --write-tree --name-only --no-messages cccccccccccccccccccccccccccccccccccccccc bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        "quiet cwd | git config --type=bool --get commit.gpgSign",
        "quiet cwd | git commit-tree eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee -p cccccccccccccccccccccccccccccccccccccccc -p bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb -m Merge branch 'main' into dev",
        "quiet cwd | git push --atomic origin dddddddddddddddddddddddddddddddddddddddd:refs/heads/dev",
        "quiet | gh pr list --head dev --base main --state merged --json number,state,title,baseRefName,headRefName --limit 20",
        "quiet | gh pr view 7 --json mergedAt,mergeCommit",
        "quiet cwd | git fetch -q origin +refs/heads/main:refs/remotes/origin/main",
        "quiet | gh run list --workflow deploy-all.yml --branch main --event workflow_dispatch --limit 50 --json databaseId,displayTitle,status,conclusion,headSha,createdAt,url,attempt",
        "quiet cwd | git rev-parse --verify --quiet bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb^{commit}",
        "SHOWN cwd | gh workflow run deploy-all.yml --ref main -f environment=prod",
        "quiet | git rev-parse --abbrev-ref HEAD",
        "quiet | git branch --list release/v1.2.5",
        "quiet | git rev-parse --abbrev-ref HEAD",
        "quiet | git branch -D release/v1.2.5",
        "quiet | git ls-remote --heads origin release/v1.2.5",
        "quiet | git push origin --delete release/v1.2.5",
        "quiet cwd | git rev-parse --verify --quiet refs/heads/main^{commit}",
        "quiet cwd | git fetch -q origin +refs/heads/main:refs/remotes/origin/main",
        "quiet cwd | git rev-parse --verify --quiet origin/main^{commit}",
        "quiet cwd | git merge-base --is-ancestor aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        "quiet cwd | git symbolic-ref --quiet --short HEAD",
        "quiet cwd | git merge --ff-only -q origin/main",
        "quiet cwd | git rev-parse --verify --quiet refs/heads/dev^{commit}",
        "quiet cwd | git fetch -q origin +refs/heads/dev:refs/remotes/origin/dev",
        "quiet cwd | git rev-parse --verify --quiet origin/dev^{commit}",
        "quiet cwd | git merge-base --is-ancestor aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa dddddddddddddddddddddddddddddddddddddddd",
        "quiet cwd | git symbolic-ref --quiet --short HEAD",
        "quiet cwd | git fetch -q origin dev:dev",
      ]
    `)
  })

  it('hotfix, flow dev', async () => {
    shell.base = 'main'

    await deliver()

    expect(transcript()).toMatchInlineSnapshot(`
      [
        "SHOWN | gh pr list --head release/v1.2.5 --state open --limit 5 --json number,state,title,baseRefName,headRefName",
        "SHOWN | gh pr view 42 --json number,state,title,baseRefName,headRefName",
        "quiet cwd | git fetch -q origin +refs/heads/main:refs/remotes/origin/main +refs/heads/dev:refs/remotes/origin/dev +refs/heads/release/v1.2.5:refs/remotes/origin/release/v1.2.5",
        "quiet cwd | git merge-tree --write-tree --name-only --no-messages origin/main origin/release/v1.2.5",
        "quiet | git commit-tree eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee -p origin/main -m infra-kit deliver preflight",
        "quiet cwd | git merge-tree --write-tree --name-only --no-messages origin/dev dddddddddddddddddddddddddddddddddddddddd",
        "quiet cwd | git rev-parse --verify --quiet refs/heads/main^{commit}",
        "quiet cwd | git rev-list --left-right --count origin/main...main",
        "quiet cwd | git rev-parse --verify --quiet refs/heads/dev^{commit}",
        "quiet cwd | git rev-list --left-right --count origin/dev...dev",
        "quiet | git rev-parse --show-toplevel",
        "quiet cwd | git worktree list --porcelain",
        "quiet | gh pr view 42 --json number,state,title,baseRefName,headRefName",
        "quiet | gh pr merge 42 --squash --admin --delete-branch",
        "quiet cwd | git fetch -q origin +refs/heads/main:refs/remotes/origin/main +refs/heads/dev:refs/remotes/origin/dev",
        "quiet cwd | git rev-parse --verify --quiet origin/dev^{commit}",
        "quiet cwd | git rev-parse --verify --quiet origin/main^{commit}",
        "quiet cwd | git merge-base --is-ancestor bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb cccccccccccccccccccccccccccccccccccccccc",
        "quiet cwd | git merge-base --is-ancestor cccccccccccccccccccccccccccccccccccccccc bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        "quiet cwd | git merge-tree --write-tree --name-only --no-messages cccccccccccccccccccccccccccccccccccccccc bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        "quiet cwd | git config --type=bool --get commit.gpgSign",
        "quiet cwd | git commit-tree eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee -p cccccccccccccccccccccccccccccccccccccccc -p bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb -m Merge branch 'main' into dev",
        "quiet cwd | git push --atomic origin dddddddddddddddddddddddddddddddddddddddd:refs/heads/dev",
        "quiet | gh pr view 42 --json mergedAt,mergeCommit",
        "quiet cwd | git fetch -q origin +refs/heads/main:refs/remotes/origin/main",
        "quiet | gh run list --workflow deploy-all.yml --branch main --event workflow_dispatch --limit 50 --json databaseId,displayTitle,status,conclusion,headSha,createdAt,url,attempt",
        "quiet cwd | git rev-parse --verify --quiet bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb^{commit}",
        "SHOWN cwd | gh workflow run deploy-all.yml --ref main -f environment=prod",
        "quiet | git rev-parse --abbrev-ref HEAD",
        "quiet | git branch --list release/v1.2.5",
        "quiet | git rev-parse --abbrev-ref HEAD",
        "quiet | git branch -D release/v1.2.5",
        "quiet | git ls-remote --heads origin release/v1.2.5",
        "quiet | git push origin --delete release/v1.2.5",
        "quiet cwd | git rev-parse --verify --quiet refs/heads/main^{commit}",
        "quiet cwd | git fetch -q origin +refs/heads/main:refs/remotes/origin/main",
        "quiet cwd | git rev-parse --verify --quiet origin/main^{commit}",
        "quiet cwd | git merge-base --is-ancestor aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        "quiet cwd | git symbolic-ref --quiet --short HEAD",
        "quiet cwd | git merge --ff-only -q origin/main",
        "quiet cwd | git rev-parse --verify --quiet refs/heads/dev^{commit}",
        "quiet cwd | git fetch -q origin +refs/heads/dev:refs/remotes/origin/dev",
        "quiet cwd | git rev-parse --verify --quiet origin/dev^{commit}",
        "quiet cwd | git merge-base --is-ancestor aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa dddddddddddddddddddddddddddddddddddddddd",
        "quiet cwd | git symbolic-ref --quiet --short HEAD",
        "quiet cwd | git fetch -q origin dev:dev",
      ]
    `)
  })

  it('flow main', async () => {
    shell.base = 'main'
    vi.mocked(resolveGitFlow).mockResolvedValue('main')

    await deliver()

    expect(transcript()).toMatchInlineSnapshot(`
      [
        "SHOWN | gh pr list --head release/v1.2.5 --state open --limit 5 --json number,state,title,baseRefName,headRefName",
        "SHOWN | gh pr view 42 --json number,state,title,baseRefName,headRefName",
        "quiet cwd | git fetch -q origin +refs/heads/main:refs/remotes/origin/main +refs/heads/release/v1.2.5:refs/remotes/origin/release/v1.2.5",
        "quiet cwd | git merge-tree --write-tree --name-only --no-messages origin/main origin/release/v1.2.5",
        "quiet | git commit-tree eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee -p origin/main -m infra-kit deliver preflight",
        "quiet cwd | git rev-parse --verify --quiet refs/heads/main^{commit}",
        "quiet cwd | git rev-list --left-right --count origin/main...main",
        "quiet | git rev-parse --show-toplevel",
        "quiet cwd | git worktree list --porcelain",
        "quiet | gh pr view 42 --json number,state,title,baseRefName,headRefName",
        "quiet | gh pr merge 42 --squash --admin --delete-branch",
        "quiet | gh pr view 42 --json mergedAt,mergeCommit",
        "quiet cwd | git fetch -q origin +refs/heads/main:refs/remotes/origin/main",
        "quiet | gh run list --workflow deploy-all.yml --branch main --event workflow_dispatch --limit 50 --json databaseId,displayTitle,status,conclusion,headSha,createdAt,url,attempt",
        "quiet cwd | git rev-parse --verify --quiet bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb^{commit}",
        "SHOWN cwd | gh workflow run deploy-all.yml --ref main -f environment=prod",
        "quiet | git rev-parse --abbrev-ref HEAD",
        "quiet | git branch --list release/v1.2.5",
        "quiet | git rev-parse --abbrev-ref HEAD",
        "quiet | git branch -D release/v1.2.5",
        "quiet | git ls-remote --heads origin release/v1.2.5",
        "quiet | git push origin --delete release/v1.2.5",
        "quiet cwd | git rev-parse --verify --quiet refs/heads/main^{commit}",
        "quiet cwd | git fetch -q origin +refs/heads/main:refs/remotes/origin/main",
        "quiet cwd | git rev-parse --verify --quiet origin/main^{commit}",
        "quiet cwd | git merge-base --is-ancestor aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      ]
    `)
  })
})

describe('the Jira step of a delivery', () => {
  const rejectedCredentials = () => {
    return new JiraApiError({ status: 404, seraphLoginReason: 'AUTHENTICATED_FAILED', body: '', context: 'Failed' })
  }

  it('names the token when Jira rejects the credentials, and the delivery still succeeds', async () => {
    vi.mocked(deliverJiraRelease).mockRejectedValue(rejectedCredentials())

    const result = await deliver()

    expect(result.structuredContent.success).toBe(true)
    expect(vi.mocked(deliverJiraRelease).mock.calls[0]?.[0]).toEqual({ versionName: 'v1.2.5' })

    expect(vi.mocked(logger.error).mock.calls.at(-1)?.[1]).toBe(
      'Failed to deliver Jira release (non-blocking) — reissue the Atlassian API token and update JIRA_TOKEN',
    )
  })

  it('gives no hint for any other failure', async () => {
    vi.mocked(deliverJiraRelease).mockRejectedValue(new Error('offline'))

    await deliver()

    expect(vi.mocked(logger.error).mock.calls.at(-1)?.[1]).toBe('Failed to deliver Jira release (non-blocking)')
  })

  it('is not reached after a failed step, and the global quiet flag is as it was', async () => {
    shell.failOn = 'gh pr merge 42'

    await expect(deliver()).rejects.toThrow(/then resume: /)

    expect(deliverJiraRelease).not.toHaveBeenCalled()
    expect($.quiet).toBe(false)
  })

  it('runs with the global quiet flag off', async () => {
    const seen: unknown[] = []

    vi.mocked(deliverJiraRelease).mockImplementation(async () => {
      seen.push($.quiet)

      return {} as never
    })

    await deliver()

    expect(seen).toEqual([false])
  })
})
