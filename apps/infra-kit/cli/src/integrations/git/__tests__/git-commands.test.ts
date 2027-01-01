import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  addTrackingWorktree,
  addWorktree,
  checkoutDetached,
  checkoutNewBranch,
  commitTree,
  countDivergence,
  createBranchFromOrigin,
  createEmptyCommit,
  createWorktreesRoot,
  deleteRef,
  fastForwardCheckedOut,
  fastForwardElsewhere,
  fetchOrigin,
  fetchOriginBranch,
  fetchOriginOrThrow,
  fetchOriginPruned,
  fetchRefspec,
  grepTrackedFiles,
  hasCommitSigning,
  hasLocalBranch,
  hasOriginBranchEndingIn,
  hasSubmodules,
  hasValidBranchName,
  listDatedRefs,
  listOriginBranchLines,
  listRefs,
  listUnmergedPaths,
  mergeAndCommit,
  probeIgnored,
  probeOriginBranch,
  pruneWorktrees,
  pullFastForward,
  pushWithUpstream,
  readCheckedOutBranch,
  readCommitLog,
  readDivergence,
  readFileAtCommit,
  readGitCommonDir,
  readHeadSha,
  readOriginDefaultBranch,
  readOriginHeads,
  readUpstream,
  readUpstreamRef,
  readWorktreeStatus,
  removeWorktree,
  runGit,
  showFile,
  stageFile,
  startMerge,
  switchBranch,
  tryDeleteLocalBranch,
  tryPushWithUpstream,
  trySwitchBranch,
  verifyInsideRepo,
  verifyOriginExists,
} from '..'
import type { FakeCommandOptions, FakeCommandResult } from './zx-command-mock'

const shell = vi.hoisted(() => {
  return { calls: [] as { command: string; options: unknown }[], answer: {} as unknown }
})

vi.mock('zx', async (importOriginal) => {
  const { zxCommandMock } = await import('./zx-command-mock')

  return {
    ...(await importOriginal<typeof import('zx')>()),
    $: zxCommandMock((command: string, options: FakeCommandOptions) => {
      shell.calls.push({ command, options })

      return shell.answer as FakeCommandResult
    }),
  }
})

const answer = (result: FakeCommandResult): void => {
  shell.answer = result
}

beforeEach(() => {
  shell.calls = []
  shell.answer = {}
})

const PROBE = { nothrow: true, quiet: true }
const QUIET = { quiet: true }

/** One row per function: the exact command line, and the options that decide relay, rejection and directory. */
const COMMANDS: [name: string, run: () => Promise<unknown>, command: string, options: Record<string, unknown>][] = [
  [
    'commitTree',
    () => {
      return commitTree({ tree: 't1', parents: ['p1'], message: 'm' })
    },
    'git commit-tree t1 -p p1 -m m',
    QUIET,
  ],
  [
    'commitTree, signed merge',
    () => {
      return commitTree({ cwd: '/repo', tree: 't1', parents: ['p1', 'p2'], message: 'm', sign: true })
    },
    'git commit-tree -S t1 -p p1 -p p2 -m m',
    { ...QUIET, cwd: '/repo' },
  ],
  [
    'fastForwardCheckedOut',
    () => {
      return fastForwardCheckedOut('/repo', 'dev')
    },
    'git merge --ff-only -q origin/dev',
    { ...PROBE, cwd: '/repo' },
  ],
  [
    'fastForwardElsewhere',
    () => {
      return fastForwardElsewhere('/repo', 'dev')
    },
    'git fetch -q origin dev:dev',
    { ...PROBE, cwd: '/repo' },
  ],
  [
    'hasCommitSigning',
    () => {
      return hasCommitSigning('/repo')
    },
    'git config --type=bool --get commit.gpgSign',
    { ...PROBE, cwd: '/repo' },
  ],
  [
    'readCheckedOutBranch',
    () => {
      return readCheckedOutBranch('/repo')
    },
    'git symbolic-ref --quiet --short HEAD',
    { ...PROBE, cwd: '/repo' },
  ],
  [
    'readDivergence',
    () => {
      return readDivergence('/repo', 'dev')
    },
    'git rev-list --left-right --count origin/dev...dev',
    { ...QUIET, cwd: '/repo' },
  ],
  [
    'checkoutDetached',
    () => {
      return checkoutDetached('/repo', 'a1')
    },
    'git checkout --detach a1',
    { ...QUIET, cwd: '/repo' },
  ],
  [
    'mergeAndCommit',
    () => {
      return mergeAndCommit('/repo', 'a1', 'm')
    },
    'git merge a1 --no-edit -m m',
    { ...QUIET, cwd: '/repo' },
  ],
  [
    'startMerge',
    () => {
      return startMerge('/repo', 'a1', 'm')
    },
    'git merge --no-commit a1 -m m',
    { ...QUIET, cwd: '/repo' },
  ],
  [
    'listUnmergedPaths',
    () => {
      return listUnmergedPaths('/repo')
    },
    'git diff --name-only --diff-filter=U',
    { ...QUIET, cwd: '/repo' },
  ],
  [
    'readFileAtCommit',
    () => {
      return readFileAtCommit('/repo', 'a1', 'x')
    },
    'git show a1:x',
    { ...QUIET, cwd: '/repo' },
  ],
  [
    'stageFile',
    () => {
      return stageFile('/repo', 'x')
    },
    'git add -- x',
    { ...QUIET, cwd: '/repo' },
  ],
  [
    'fetchOriginPruned',
    () => {
      return fetchOriginPruned('/repo')
    },
    'git fetch origin --prune',
    { ...QUIET, cwd: '/repo' },
  ],
  [
    'readGitCommonDir',
    () => {
      return readGitCommonDir('/repo')
    },
    'git rev-parse --git-common-dir',
    { ...QUIET, cwd: '/repo' },
  ],
  [
    'hasSubmodules',
    () => {
      return hasSubmodules('/repo')
    },
    'git submodule status',
    { ...QUIET, cwd: '/repo' },
  ],
  [
    'readHeadSha, in a directory',
    () => {
      return readHeadSha('/repo')
    },
    'git rev-parse HEAD',
    { ...QUIET, cwd: '/repo' },
  ],
  [
    'addTrackingWorktree',
    () => {
      return addTrackingWorktree('/wt', 'feature/x')
    },
    'git worktree add --track -b feature/x /wt origin/feature/x',
    {},
  ],
  [
    'addWorktree',
    () => {
      return addWorktree('/wt', 'dev')
    },
    'git worktree add /wt dev',
    {},
  ],
  [
    'checkoutNewBranch',
    () => {
      return checkoutNewBranch('release/v1')
    },
    'git checkout -b release/v1',
    QUIET,
  ],
  [
    'countDivergence',
    () => {
      return countDivergence('dev')
    },
    'git rev-list --left-right --count origin/dev...dev',
    PROBE,
  ],
  [
    'createBranchFromOrigin',
    () => {
      return createBranchFromOrigin('feature/x', 'dev')
    },
    'git branch --no-track feature/x origin/dev',
    QUIET,
  ],
  [
    'createEmptyCommit',
    () => {
      return createEmptyCommit()
    },
    "git commit --allow-empty-message --allow-empty --message ''",
    QUIET,
  ],
  [
    'createWorktreesRoot',
    () => {
      return createWorktreesRoot('/wts')
    },
    'mkdir -p /wts',
    {},
  ],
  [
    'deleteRef',
    () => {
      return deleteRef('/repo', 'refs/x')
    },
    'git update-ref -d refs/x',
    { ...QUIET, cwd: '/repo' },
  ],
  [
    'fetchOriginOrThrow',
    () => {
      return fetchOriginOrThrow()
    },
    'git fetch origin',
    QUIET,
  ],
  [
    'fetchRefspec',
    () => {
      return fetchRefspec('/repo', 'refs/heads/x')
    },
    'git fetch origin refs/heads/x',
    { ...QUIET, cwd: '/repo' },
  ],
  [
    'grepTrackedFiles',
    () => {
      return grepTrackedFiles('/repo', 'a|b')
    },
    'git grep -lIzE a|b',
    { ...PROBE, cwd: '/repo' },
  ],
  [
    'hasOriginBranchEndingIn',
    () => {
      return hasOriginBranchEndingIn('x')
    },
    'git ls-remote --heads origin x',
    PROBE,
  ],
  [
    'pullFastForward',
    () => {
      return pullFastForward('dev')
    },
    'git pull --ff-only origin dev',
    QUIET,
  ],
  [
    'pushWithUpstream',
    () => {
      return pushWithUpstream('x')
    },
    'git push -u origin x',
    QUIET,
  ],
  [
    'readCommitLog',
    () => {
      return readCommitLog({ cwd: '/repo', since: '2027-01-01', format: '--format=%H' })
    },
    'git log --no-merges --name-only --since=2027-01-01 --format=%H',
    { ...QUIET, cwd: '/repo' },
  ],
  [
    'readHeadSha',
    () => {
      return readHeadSha()
    },
    'git rev-parse HEAD',
    QUIET,
  ],
  [
    'readUpstreamRef',
    () => {
      return readUpstreamRef('/repo', 'x')
    },
    'git rev-parse --symbolic-full-name x@{upstream}',
    { ...QUIET, cwd: '/repo' },
  ],
  [
    'readWorktreeStatus, quiet',
    () => {
      return readWorktreeStatus('/wt', { quiet: true })
    },
    'git -C /wt status --porcelain',
    QUIET,
  ],
  [
    'switchBranch',
    () => {
      return switchBranch('dev', { quiet: false })
    },
    'git switch dev',
    { quiet: false },
  ],
  [
    'tryDeleteLocalBranch',
    () => {
      return tryDeleteLocalBranch('x')
    },
    'git branch -D x',
    PROBE,
  ],
  [
    'tryPushWithUpstream',
    () => {
      return tryPushWithUpstream('x')
    },
    'git push -u origin x',
    PROBE,
  ],
  [
    'trySwitchBranch',
    () => {
      return trySwitchBranch('dev')
    },
    'git switch dev',
    PROBE,
  ],
  ['fetchOrigin', fetchOrigin, 'git fetch origin', PROBE],
  [
    'fetchOriginBranch',
    () => {
      return fetchOriginBranch('dev')
    },
    'git fetch origin dev',
    PROBE,
  ],
  [
    'hasLocalBranch',
    () => {
      return hasLocalBranch('dev')
    },
    'git show-ref --verify --quiet refs/heads/dev',
    PROBE,
  ],
  [
    'hasValidBranchName',
    () => {
      return hasValidBranchName('feature/x')
    },
    'git check-ref-format --branch feature/x',
    PROBE,
  ],
  [
    'listDatedRefs',
    () => {
      return listDatedRefs('refs/heads/a/', 'refs/heads/b/')
    },
    'git for-each-ref --format=%(refname)%09%(committerdate:iso-strict) refs/heads/a/ refs/heads/b/',
    QUIET,
  ],
  [
    'listOriginBranchLines',
    () => {
      return listOriginBranchLines('release/v*')
    },
    'git ls-remote --heads origin release/v*',
    QUIET,
  ],
  [
    'listRefs',
    () => {
      return listRefs('refs/heads/a/')
    },
    'git for-each-ref --format=%(refname) refs/heads/a/',
    QUIET,
  ],
  [
    'probeIgnored',
    () => {
      return probeIgnored('/pkg', '.auth/state.json')
    },
    'git -c core.excludesFile=/dev/null check-ignore -q .auth/state.json',
    { ...PROBE, cwd: '/pkg' },
  ],
  [
    'probeOriginBranch',
    () => {
      return probeOriginBranch('dev')
    },
    'git ls-remote --exit-code origin refs/heads/dev',
    PROBE,
  ],
  ['pruneWorktrees', pruneWorktrees, 'git worktree prune', {}],
  [
    'readOriginDefaultBranch',
    readOriginDefaultBranch,
    'git symbolic-ref --quiet --short refs/remotes/origin/HEAD',
    PROBE,
  ],
  ['readOriginHeads', readOriginHeads, 'git ls-remote --heads origin', PROBE],
  [
    'readUpstream',
    () => {
      return readUpstream('feature/x')
    },
    'git for-each-ref --format=%(upstream:short) refs/heads/feature/x',
    PROBE,
  ],
  [
    'readWorktreeStatus',
    () => {
      return readWorktreeStatus('/wt')
    },
    'git -C /wt status --porcelain',
    {},
  ],
  [
    'removeWorktree',
    () => {
      return removeWorktree('/wt')
    },
    'git worktree remove /wt',
    {},
  ],
  [
    'runGit',
    () => {
      return runGit('/repo', ['add', '--', 'a b'], { input: 'x', allowFailure: true })
    },
    'git add -- a b',
    { ...PROBE, cwd: '/repo', input: 'x' },
  ],
  [
    'showFile',
    () => {
      return showFile('/repo', 'origin/main', 'infra-kit.json')
    },
    'git -C /repo show origin/main:infra-kit.json',
    PROBE,
  ],
  ['verifyInsideRepo', verifyInsideRepo, 'git rev-parse --git-dir', QUIET],
  ['verifyOriginExists', verifyOriginExists, 'git remote get-url origin', QUIET],
]

describe('git command lines', () => {
  it.each(COMMANDS)('%s', async (_name, run, command, options) => {
    await run()

    expect(shell.calls).toEqual([{ command, options }])
  })
})

describe('answers read from git', () => {
  it('reads how far a branch and its origin copy are apart', async () => {
    answer({ stdout: '2\t3\n' })
    expect(await countDivergence('dev')).toEqual({ behind: '2', ahead: '3' })

    answer({ exitCode: 128 })
    expect(await countDivergence('dev')).toBeNull()
  })

  it('answers why a switch or a push was refused', async () => {
    expect(await trySwitchBranch('dev')).toBeNull()
    expect(await tryPushWithUpstream('dev')).toBeNull()

    answer({ exitCode: 1, stderr: 'denied\n' })
    expect(await trySwitchBranch('dev')).toBe('denied')
    expect(await tryPushWithUpstream('dev')).toBe('denied')

    answer({ exitCode: 1 })
    expect(await tryPushWithUpstream('dev')).toBe('git push exited 1')
  })

  it('tells an unpublished branch from an origin that cannot be asked', async () => {
    expect(await hasOriginBranchEndingIn('x')).toBe(false)

    answer({ stdout: 'a1\trefs/heads/x\n' })
    expect(await hasOriginBranchEndingIn('x')).toBe(true)

    answer({ exitCode: 128 })
    expect(await hasOriginBranchEndingIn('x')).toBeNull()
  })

  it('tells an absent origin branch from an origin that cannot be asked', async () => {
    expect(await probeOriginBranch('dev')).toEqual({ state: 'present' })

    answer({ exitCode: 2 })
    expect(await probeOriginBranch('dev')).toEqual({ state: 'absent' })

    answer({ exitCode: 128, stderr: 'could not resolve host\n' })
    expect(await probeOriginBranch('dev')).toEqual({ state: 'unknown', stderr: 'could not resolve host' })
  })

  it('reads the default branch without its remote, and null when there is none', async () => {
    answer({ stdout: 'origin/trunk\n' })
    expect(await readOriginDefaultBranch()).toBe('trunk')

    answer({ exitCode: 1 })
    expect(await readOriginDefaultBranch()).toBeNull()
  })

  it('reads the branches on origin, or why they cannot be read', async () => {
    answer({ stdout: 'a1\trefs/heads/dev\nb2\trefs/heads/feature/x\n' })
    expect(await readOriginHeads()).toEqual({ refs: ['refs/heads/dev', 'refs/heads/feature/x'] })

    answer({ exitCode: 128, stderr: 'denied\n' })
    expect(await readOriginHeads()).toEqual({ stderr: 'denied' })
  })

  it('reads refs with their dates', async () => {
    answer({ stdout: 'refs/heads/feature/x\t2027-01-01T10:00:00+00:00\n' })

    expect(await listDatedRefs('refs/heads/', 'refs/remotes/')).toEqual([
      { ref: 'refs/heads/feature/x', committedAt: new Date('2027-01-01T10:00:00Z') },
    ])
  })

  it('reports ignored, not ignored, and a git that failed', async () => {
    expect(await probeIgnored('/pkg', 'a')).toEqual({ ignored: true })

    answer({ exitCode: 1 })
    expect(await probeIgnored('/pkg', 'a')).toEqual({ ignored: false })

    answer({ exitCode: 128 })
    expect(await probeIgnored('/pkg', 'a')).toEqual({ failure: 'exit 128' })
  })

  it('answers null for a file git cannot show', async () => {
    answer({ exitCode: 128 })

    expect(await showFile('/repo', 'origin/main', 'x')).toBeNull()
  })

  it('keeps the two status columns of a dirty worktree', async () => {
    answer({ stdout: ' M a.ts\n?? b.ts\n' })

    expect(await readWorktreeStatus('/wt')).toEqual([' M a.ts', '?? b.ts'])
  })
})
