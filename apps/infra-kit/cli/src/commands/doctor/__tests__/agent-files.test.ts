import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { writeAgentFiles } from 'src/commands/setup/init/agent-files'
import { getProjectRoot, getRepoName } from 'src/integrations/git'
import { resetInfraKitConfigCache } from 'src/lib/infra-kit-config'

import { checkAgentFiles } from '../checks/guidance'

vi.mock('src/integrations/git', () => {
  return {
    getProjectRoot: vi.fn(),
    getRepoName: vi.fn(),
    // Mirror the real signature: with a linked-worktree-free test repo the main
    // root IS the given toplevel, so echo the passed cwd back.
    getMainRepoRoot: vi.fn(async (cwd?: string) => {
      return cwd
    }),
  }
})

const writeFile = (filePath: string, content: string): void => {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, content, 'utf-8')
}

const withTmpRepo = async (fn: (tmp: string) => Promise<void>, opts: { repo?: boolean } = {}): Promise<void> => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'infra-kit-doctor-agents-test-'))

  vi.mocked(getProjectRoot).mockResolvedValue(tmp)
  vi.mocked(getRepoName).mockResolvedValue(path.basename(tmp))

  if (opts.repo !== false) {
    writeFile(path.join(tmp, 'infra-kit.json'), '{}\n')
  }

  // getInfraKitConfigPaths memoizes on `cwd + homedir`, neither of which changes between
  // tests here (only the mocked getProjectRoot does), so the memo would hand this test the
  // PREVIOUS test's already-deleted tmp repo. Drop it on entry and exit.
  resetInfraKitConfigCache()

  try {
    await fn(tmp)
  } finally {
    resetInfraKitConfigCache()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}

const statusOf = (checks: { name: string; status: string }[], name: string): string | undefined => {
  return checks.find((c) => {
    return c.name === name
  })?.status
}

describe('checkAgentFiles', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  /**
   * A check that did not run is a `skip` row, never an absence, because a missing row reads as "nothing
   * to report" when it means "never looked".
   */
  it('reports a skip outside an infra-kit repo (never crashes, never vanishes)', async () => {
    await withTmpRepo(
      async () => {
        await expect(checkAgentFiles()).resolves.toEqual([
          { name: 'CLAUDE.md block', status: 'skip', message: 'no infra-kit config in this repo' },
          { name: 'Guidance version', status: 'skip', message: 'no infra-kit config in this repo' },
        ])
      },
      { repo: false },
    )
  })

  it('checks only CLAUDE.md after init runs the agent-files step — no AGENTS.md or .cursor check', async () => {
    await withTmpRepo(async () => {
      await writeAgentFiles()

      const checks = await checkAgentFiles()

      expect(checks).toHaveLength(2)
      expect(statusOf(checks, 'CLAUDE.md block')).toBe('pass')
      expect(statusOf(checks, 'Guidance version')).toBe('pass')
      // The legacy AGENTS.md and .cursor/rules checks no longer exist.
      expect(statusOf(checks, 'AGENTS.md block')).toBeUndefined()
      expect(statusOf(checks, '.cursor/rules block')).toBeUndefined()
    })
  })

  it('flags a missing CLAUDE.md block', async () => {
    await withTmpRepo(async (tmp) => {
      await writeAgentFiles()
      fs.rmSync(path.join(tmp, 'CLAUDE.md'))

      const checks = await checkAgentFiles()

      expect(statusOf(checks, 'CLAUDE.md block')).toBe('fail')
    })
  })
})
