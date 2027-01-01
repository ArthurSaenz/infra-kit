import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { getProjectRoot } from 'src/integrations/git'
import { logger } from 'src/lib/logger'

import { resolveGitRoot } from '../git-root'

vi.mock('src/integrations/git', () => {
  return { getProjectRoot: vi.fn() }
})

vi.mock('src/lib/logger', () => {
  return { logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() } }
})

let home: string
let repo: string

/** Every string `logger.info` was called with during the current test. */
const infoLines = (): string[] => {
  return vi.mocked(logger.info).mock.calls.map((call) => {
    return typeof call[0] === 'string' ? call[0] : JSON.stringify(call[0])
  })
}

beforeEach(() => {
  vi.clearAllMocks()

  home = fs.mkdtempSync(path.join(os.tmpdir(), 'git-root-home-'))
  repo = fs.mkdtempSync(path.join(os.tmpdir(), 'git-root-repo-'))

  vi.spyOn(os, 'homedir').mockReturnValue(home)
})

afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(home, { recursive: true, force: true })
  fs.rmSync(repo, { recursive: true, force: true })
})

/**
 * The shared predicate, where every assertion is paired with a SILENCE assertion.
 *
 * Silence is the contract here, not an implementation detail: `doctor` imports this same function
 * read-only to decide whether the `Agent allowlist` row is answerable, and while the predicate
 * announced, `doctor` printed `initCore`'s "Skipped … the plugin install and .mcp.json" as stderr line 1
 * — above its own report header — in every non-git directory and in `$HOME`. Without these mirrors,
 * nothing stops the log moving back in here.
 */
describe('resolveGitRoot', () => {
  it('returns the git toplevel for a repo that is not $HOME', async () => {
    vi.mocked(getProjectRoot).mockResolvedValue(repo)

    await expect(resolveGitRoot()).resolves.toBe(repo)
    expect(infoLines()).toHaveLength(0)
  })

  it('returns null and says nothing when the git seam answers blank stdout', async () => {
    // `getProjectRoot` is `result.stdout.trim()` and rejects only when the shell-out fails,
    // so blank stdout RESOLVES as ''. Accepting it would write cwd-relative files while the
    // caller announces the wrong path, and `'' !== homedir()` would let the $HOME check pass.
    vi.mocked(getProjectRoot).mockResolvedValue('')

    await expect(resolveGitRoot()).resolves.toBeNull()
    expect(infoLines()).toHaveLength(0)
  })

  it('returns null and says nothing when the git seam answers whitespace-only stdout', async () => {
    vi.mocked(getProjectRoot).mockResolvedValue('  \n\t')

    await expect(resolveGitRoot()).resolves.toBeNull()
    expect(infoLines()).toHaveLength(0)
  })

  it('returns null and says nothing when the resolved root is $HOME', async () => {
    // "Inside a git repo" does not protect $HOME: git-managed dotfiles put a repo there.
    vi.mocked(getProjectRoot).mockResolvedValue(home)

    await expect(resolveGitRoot()).resolves.toBeNull()
    expect(infoLines()).toHaveLength(0)
  })

  it('returns null and says nothing when the git seam rejects', async () => {
    vi.mocked(getProjectRoot).mockRejectedValue(new Error('not a git repository'))

    await expect(resolveGitRoot()).resolves.toBeNull()
    expect(infoLines()).toHaveLength(0)
  })
})
