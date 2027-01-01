import { spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { $ } from 'zx'

import { OperationError } from 'src/lib/errors/operation-error'

import {
  assertPristineWorktree,
  hasMergeInProgress,
  resetScratchWorktree,
  scratchWorktreePath,
  withScratchWorktree,
} from '../scratch-worktree'

/**
 * Real temporary repositories, not command-string mocks.
 *
 * Everything asserted here is a claim about git's behaviour — that a detached
 * worktree can be created while the same branch is checked out elsewhere, that an
 * unaborted conflict poisons the next checkout, that `reset --hard` leaves
 * untracked files. A mock would encode our *belief* about each of those and keep
 * passing when the belief is wrong, which is exactly how the defect this module
 * replaces survived review.
 */

const tmpRoots: string[] = []

const git = async (cwd: string, ...args: string[]): Promise<string> => {
  const result = await $({ cwd, quiet: true })`git ${args}`

  return result.stdout.trim()
}

/** A bare origin plus a clone with `dev` and two release branches. */
const makeFixture = async (): Promise<{ repo: string; origin: string }> => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ik-scratch-'))

  tmpRoots.push(root)

  const origin = path.join(root, 'origin.git')
  const repo = path.join(root, 'work')

  await $({ quiet: true })`git init -q --bare ${origin}`
  await $({ quiet: true })`git clone -q ${origin} ${repo}`

  await git(repo, 'config', 'user.email', 'test@example.com')
  await git(repo, 'config', 'user.name', 'Test')

  await fs.writeFile(path.join(repo, 'a.txt'), 'base\n')
  await git(repo, 'add', '.')
  await git(repo, 'commit', '-qm', 'base')
  await git(repo, 'branch', '-M', 'dev')
  await git(repo, 'push', '-q', '-u', 'origin', 'dev')

  // Each release branch forks from `dev` and edits the SAME line, so any two of
  // them genuinely conflict. Branching them off each other instead would make
  // the "conflict" cases fast-forward silently and the cascade test vacuous.
  for (const version of ['1.0.0', '1.1.0']) {
    await git(repo, 'switch', '-q', 'dev')
    await git(repo, 'switch', '-qc', `release/v${version}`)
    await fs.writeFile(path.join(repo, 'a.txt'), `base\nrelease ${version}\n`)
    await git(repo, 'commit', '-qam', `release ${version}`)
    await git(repo, 'push', '-q', '-u', 'origin', `release/v${version}`)
  }

  await git(repo, 'switch', '-q', 'dev')
  await fs.writeFile(path.join(repo, 'b.txt'), 'from dev\n')
  await git(repo, 'add', '.')
  await git(repo, 'commit', '-qm', 'dev work')
  await git(repo, 'push', '-q', 'origin', 'dev')
  await git(repo, 'fetch', '-q', 'origin')

  return { repo, origin }
}

const worktreePaths = async (repo: string): Promise<string[]> => {
  const out = await git(repo, 'worktree', 'list', '--porcelain')

  return out
    .split('\n')
    .filter((line) => {
      return line.startsWith('worktree ')
    })
    .map((line) => {
      return line.slice('worktree '.length)
    })
}

beforeEach(() => {
  // Deterministic, per-test scratch id (the production default is the session id).
  process.env.INFRA_KIT_SESSION = `test${Math.floor(Date.now() % 100000)}`
})

afterAll(async () => {
  await Promise.all(
    tmpRoots.map((root) => {
      return fs.rm(root, { recursive: true, force: true })
    }),
  )
})

describe('scratchWorktreePath', () => {
  it('lives beside the main checkout, so it is invisible to `git status`', async () => {
    const { repo } = await makeFixture()

    const scratch = await scratchWorktreePath(repo)

    expect(scratch.startsWith(path.join(`${repo}-worktrees`, 'merge-dev', '.scratch-'))).toBe(true)

    // The load-bearing property: an untracked dir in the main checkout would make
    // isWorkingTreeClean false for every other release command in this CLI.
    await fs.mkdir(scratch, { recursive: true })
    expect(await git(repo, 'status', '--porcelain')).toBe('')
  })

  it('has no `.git` segment, which Vite denies to every browser-mode test', async () => {
    const { repo } = await makeFixture()

    const scratch = await scratchWorktreePath(repo)

    expect(scratch.split(path.sep)).not.toContain('.git')
  })

  it('resolves to the main checkout when run from a linked worktree', async () => {
    const { repo } = await makeFixture()
    // A linked worktree's common dir comes back realpath'd (macOS tmp is `/var` → `/private/var`).
    const mainRepo = await fs.realpath(repo)
    const linked = `${mainRepo}-linked`

    await git(mainRepo, 'worktree', 'add', '-q', linked, 'release/v1.0.0')

    expect(await scratchWorktreePath(linked)).toBe(await scratchWorktreePath(mainRepo))
  })

  it('is named by the process, not by the terminal, so two runs from one terminal cannot collide', async () => {
    const { repo } = await makeFixture()

    process.env.INFRA_KIT_SESSION = 'aaaa1111'

    expect(path.basename(await scratchWorktreePath(repo))).toBe(`.scratch-${process.pid}`)
  })
})

describe('withScratchWorktree', () => {
  it('creates a detached checkout even while every release branch is checked out elsewhere', async () => {
    const { repo } = await makeFixture()

    // Reproduce this team's normal layout: the branch is already occupied.
    const occupied = path.join(path.dirname(repo), 'occupied')

    await git(repo, 'worktree', 'add', '-q', occupied, 'release/v1.0.0')

    // The occupying worktree is PRISTINE — nothing staged, nothing modified.
    expect(await git(occupied, 'status', '--porcelain')).toBe('')

    // And the old engine still fails outright. git's rule is about the branch
    // being checked out ANYWHERE, not about whether that checkout has changes,
    // so "the worktree is clean" is not a condition anything could test its way
    // out of. Capturing the exact wording because it is what a human sees.
    const switchError = await git(repo, 'switch', 'release/v1.0.0').catch((error: unknown) => {
      return String((error as { stderr?: string }).stderr ?? error)
    })

    expect(switchError).toMatch(/is already used by worktree at/)

    const seen = await withScratchWorktree({ cwd: repo, anchor: 'origin/dev' }, async (worktree) => {
      await git(worktree.path, 'checkout', '--detach', 'origin/release/v1.0.0')

      return git(worktree.path, 'rev-parse', 'HEAD')
    })

    expect(seen).toBe(await git(repo, 'rev-parse', 'origin/release/v1.0.0'))
  })

  it('removes the worktree even when the callback throws', async () => {
    const { repo } = await makeFixture()
    const before = await worktreePaths(repo)

    await expect(
      withScratchWorktree({ cwd: repo, anchor: 'origin/dev' }, async () => {
        throw new Error('boom')
      }),
    ).rejects.toThrow('boom')

    expect(await worktreePaths(repo)).toEqual(before)
  })

  describe('checkouts left by other runs', () => {
    const scratchNamed = async (repo: string, name: string): Promise<string> => {
      const dir = path.join(path.dirname(await scratchWorktreePath(repo)), name)

      await git(repo, 'worktree', 'add', '--detach', '-q', dir, 'origin/dev')

      return dir
    }

    const run = (repo: string): Promise<string> => {
      return withScratchWorktree({ cwd: repo, anchor: 'origin/dev' }, async (worktree) => {
        return worktree.path
      })
    }

    const pathExists = async (dir: string): Promise<boolean> => {
      return fs.stat(dir).then(
        () => {
          return true
        },
        () => {
          return false
        },
      )
    }

    it('removes the one of a dead process, and keeps a live one and any other name', async () => {
      const { repo } = await makeFixture()
      const dead = spawn(process.execPath, ['-e', ''])
      const live = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60_000)'])

      await once(dead, 'exit')

      try {
        const ofDead = await scratchNamed(repo, `.scratch-${dead.pid}`)
        const ofLive = await scratchNamed(repo, `.scratch-${live.pid}`)
        const ofSession = await scratchNamed(repo, '.scratch-5e494e62')
        const handOff = await scratchNamed(repo, 'release-v1-0-0')

        await run(repo)

        expect(await pathExists(ofDead)).toBe(false)
        expect((await worktreePaths(repo)).join()).not.toContain(`.scratch-${dead.pid}`)
        expect(await Promise.all([ofLive, ofSession, handOff].map(pathExists))).toEqual([true, true, true])
      } finally {
        live.kill()
      }
    })

    it('reuses the name of an earlier process that had the same pid', async () => {
      const { repo } = await makeFixture()
      const leftover = await scratchNamed(repo, `.scratch-${process.pid}`)

      await fs.writeFile(path.join(leftover, 'left.txt'), 'left\n')

      expect(path.basename(await run(repo))).toBe(`.scratch-${process.pid}`)
    })

    it('does not tell the operator to delete a checkout when the worktree cannot be created', async () => {
      const { repo } = await makeFixture()

      const error = await withScratchWorktree({ cwd: repo, anchor: 'no-such-ref' }, async () => {
        return undefined
      }).catch((e: unknown) => {
        return e as Error
      })

      expect(error?.message).toContain('no-such-ref')
      expect(error?.message).not.toMatch(/remove|delete/)
    })
  })

  it('recovers from a stale registration left by a hard kill', async () => {
    const { repo } = await makeFixture()
    const scratch = await scratchWorktreePath(repo)

    // Simulate SIGKILL mid-run: the registration survives, the directory does not.
    await git(repo, 'worktree', 'add', '--detach', '-q', scratch, 'origin/dev')
    await fs.rm(scratch, { recursive: true, force: true })

    // Without prune-and-retry this is `fatal: … is a missing but already
    // registered worktree`, and the command stays broken on that machine forever.
    const ok = await withScratchWorktree({ cwd: repo, anchor: 'origin/dev' }, async (worktree) => {
      return git(worktree.path, 'rev-parse', '--abbrev-ref', 'HEAD')
    })

    expect(ok).toBe('HEAD')
  })
})

describe('resetScratchWorktree / assertPristineWorktree', () => {
  it('clears a conflicted merge so the NEXT branch is unaffected — the cascade guard', async () => {
    const { repo } = await makeFixture()

    await withScratchWorktree({ cwd: repo, anchor: 'origin/dev' }, async (worktree) => {
      // Branch 1 conflicts: both sides edited a.txt.
      await git(worktree.path, 'checkout', '--detach', 'origin/release/v1.0.0')
      await expect(git(worktree.path, 'merge', 'origin/release/v1.1.0', '--no-edit')).rejects.toBeDefined()
      expect(await hasMergeInProgress(worktree.path)).toBe(true)

      await resetScratchWorktree(worktree.path)

      // Without the reset this is `error: you need to resolve your current index
      // first`, and every later branch would report an error it did not cause.
      await expect(assertPristineWorktree(worktree.path)).resolves.toBeUndefined()
      await expect(git(worktree.path, 'checkout', '--detach', 'origin/release/v1.1.0')).resolves.toBeDefined()
    })
  })

  it('removes untracked files that `reset --hard` alone would leave behind', async () => {
    const { repo } = await makeFixture()

    await withScratchWorktree({ cwd: repo, anchor: 'origin/dev' }, async (worktree) => {
      await fs.writeFile(path.join(worktree.path, 'stray.txt'), 'left over\n')

      await resetScratchWorktree(worktree.path)

      await expect(assertPristineWorktree(worktree.path)).resolves.toBeUndefined()
    })
  })

  it('removes ignored build output but keeps every node_modules for the next install', async () => {
    const { repo } = await makeFixture()
    const commonDir = path.resolve(repo, await git(repo, 'rev-parse', '--git-common-dir'))

    await fs.appendFile(path.join(commonDir, 'info', 'exclude'), 'dist/\n*.tsbuildinfo\n.turbo/\nnode_modules/\n')

    await withScratchWorktree({ cwd: repo, anchor: 'origin/dev' }, async (worktree) => {
      const at = (relative: string): string => {
        return path.join(worktree.path, relative)
      }

      const kept = ['node_modules/dep/index.js', 'packages/lib/node_modules/dep/index.js']
      const removed = ['packages/lib/dist/index.d.ts', 'packages/lib/tsconfig.tsbuildinfo', '.turbo/runs/run.json']

      for (const file of [...kept, ...removed]) {
        await fs.mkdir(path.dirname(at(file)), { recursive: true })
        await fs.writeFile(at(file), 'x\n')
      }

      await resetScratchWorktree(worktree.path)

      for (const file of kept) {
        await expect(fs.access(at(file))).resolves.toBeUndefined()
      }

      for (const file of removed) {
        await expect(fs.access(at(file))).rejects.toMatchObject({ code: 'ENOENT' })
      }
    })
  })

  it('refuses a dirty scratch worktree rather than cascading', async () => {
    const { repo } = await makeFixture()

    await withScratchWorktree({ cwd: repo, anchor: 'origin/dev' }, async (worktree) => {
      await fs.writeFile(path.join(worktree.path, 'a.txt'), 'uncommitted\n')

      await expect(assertPristineWorktree(worktree.path)).rejects.toBeInstanceOf(OperationError)
    })
  })
})
