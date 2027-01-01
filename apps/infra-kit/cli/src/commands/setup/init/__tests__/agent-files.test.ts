import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { getProjectRoot, getRepoName } from 'src/integrations/git'
import { LEGACY_IMPORT_END, LEGACY_IMPORT_START, ROOT_MARKER_END, ROOT_MARKER_START } from 'src/lib/agent-guidance'
import { resetInfraKitConfigCache } from 'src/lib/infra-kit-config'

import { writeAgentFiles } from '../agent-files'

vi.mock('src/integrations/git', async (importOriginal) => {
  return {
    ...(await importOriginal<typeof import('src/integrations/git')>()),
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

/** Sibling files a former backup policy would have left next to `basename`. */
const backupsIn = (dir: string, basename: string): string[] => {
  return fs.readdirSync(dir).filter((entry) => {
    return entry.startsWith(`${basename}.backup.`)
  })
}

/** A tmp dir that is a "valid repo" (has infra-kit.json) unless `repo: false`. */
const withTmpRepo = async (fn: (tmp: string) => Promise<void>, opts: { repo?: boolean } = {}): Promise<void> => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'infra-kit-agents-test-'))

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

describe('writeAgentFiles', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it('writes the full guidance block only to CLAUDE.md, and creates no other files, on a fresh repo', async () => {
    await withTmpRepo(async (tmp) => {
      const result = await writeAgentFiles()

      expect(result.skipped).toBe(false)
      expect(result.root).toBe(tmp)

      const claude = fs.readFileSync(path.join(tmp, 'CLAUDE.md'), 'utf-8')

      expect(claude).toContain(ROOT_MARKER_START)
      expect(claude).toContain(ROOT_MARKER_END)
      expect(claude).toContain('<!-- infra-kit:version ')
      expect(claude).toContain('# infra-kit')
      // The migrated `@AGENTS.md` import region must never appear.
      expect(claude).not.toContain(LEGACY_IMPORT_START)
      expect(claude).not.toContain('@AGENTS.md')

      // CLAUDE.md is the only output — infra-kit no longer touches AGENTS.md or .cursor.
      expect(fs.existsSync(path.join(tmp, 'AGENTS.md'))).toBe(false)
      expect(fs.existsSync(path.join(tmp, '.cursor'))).toBe(false)
    })
  })

  it('preserves existing hand-authored CLAUDE.md content and appends the block after it', async () => {
    await withTmpRepo(async (tmp) => {
      const claudePath = path.join(tmp, 'CLAUDE.md')
      const userContent = '# CLAUDE.md\n\n## Ticket Naming Convention\n\n- `[FE]` — frontend\n- `[BE]` — backend\n'

      writeFile(claudePath, userContent)

      await writeAgentFiles()

      const updated = fs.readFileSync(claudePath, 'utf-8')

      expect(updated).toContain('## Ticket Naming Convention')
      expect(updated).toContain('`[FE]` — frontend')
      expect(updated).toContain(ROOT_MARKER_START)
      // The managed block lands AFTER the hand-authored content.
      expect(updated.indexOf('## Ticket Naming Convention')).toBeLessThan(updated.indexOf(ROOT_MARKER_START))
    })
  })

  it('is idempotent — a second run does not duplicate the block and reports unchanged (same CLI version)', async () => {
    await withTmpRepo(async (tmp) => {
      await writeAgentFiles()
      const first = fs.readFileSync(path.join(tmp, 'CLAUDE.md'), 'utf-8')

      const second = await writeAgentFiles()
      const after = fs.readFileSync(path.join(tmp, 'CLAUDE.md'), 'utf-8')

      expect(after).toBe(first)
      expect(after.match(new RegExp(ROOT_MARKER_START, 'g'))?.length).toBe(1)

      expect(
        second.written.every((w) => {
          return w.action === 'unchanged'
        }),
      ).toBe(true)
    })
  })

  it('is a no-op outside an infra-kit repo (no infra-kit.json)', async () => {
    await withTmpRepo(
      async (tmp) => {
        const result = await writeAgentFiles()

        expect(result.skipped).toBe(true)
        expect(result.root).toBeNull()
        expect(fs.existsSync(path.join(tmp, 'CLAUDE.md'))).toBe(false)
      },
      { repo: false },
    )
  })

  it('refuses to write through a symlinked CLAUDE.md', async () => {
    await withTmpRepo(async (tmp) => {
      const realTarget = path.join(tmp, 'elsewhere.md')

      writeFile(realTarget, 'sensitive')
      fs.symlinkSync(realTarget, path.join(tmp, 'CLAUDE.md'))

      await expect(writeAgentFiles()).rejects.toThrow(/symlink/)
    })
  })

  it('updates an existing CLAUDE.md in place, leaving no backup sibling', async () => {
    await withTmpRepo(async (tmp) => {
      writeFile(path.join(tmp, 'CLAUDE.md'), 'previous content without markers\n')

      await writeAgentFiles()

      // The hand-authored text survives inside the file itself — no sibling copy is kept.
      const claude = fs.readFileSync(path.join(tmp, 'CLAUDE.md'), 'utf-8')

      expect(claude).toContain('previous content without markers')
      expect(claude).toContain(ROOT_MARKER_START)
      expect(backupsIn(tmp, 'CLAUDE.md')).toHaveLength(0)
    })
  })

  describe('legacy AGENTS.md migration', () => {
    /** Seed a repo in the pre-migration state: AGENTS.md (full block) + CLAUDE.md (@AGENTS.md import). */
    const seedLegacy = async (
      tmp: string,
      opts: { agentsExtra?: string; claudeExtra?: string } = {},
    ): Promise<void> => {
      const agentsBlock = `${ROOT_MARKER_START}\n# infra-kit\nlegacy body\n${ROOT_MARKER_END}\n`
      const importBlock = `${LEGACY_IMPORT_START}\n@AGENTS.md\n${LEGACY_IMPORT_END}\n`

      writeFile(path.join(tmp, 'AGENTS.md'), `${opts.agentsExtra ?? ''}${agentsBlock}`)
      writeFile(path.join(tmp, 'CLAUDE.md'), `${opts.claudeExtra ?? ''}${importBlock}`)
    }

    it('removes a purely-generated AGENTS.md and strips the @AGENTS.md import from CLAUDE.md', async () => {
      await withTmpRepo(async (tmp) => {
        await seedLegacy(tmp)

        await writeAgentFiles()

        expect(fs.existsSync(path.join(tmp, 'AGENTS.md'))).toBe(false)
        expect(backupsIn(tmp, 'AGENTS.md')).toHaveLength(0)

        // CLAUDE.md now carries the full block and no longer imports @AGENTS.md.
        const claude = fs.readFileSync(path.join(tmp, 'CLAUDE.md'), 'utf-8')

        expect(claude).toContain(ROOT_MARKER_START)
        expect(claude).not.toContain(LEGACY_IMPORT_START)
        expect(claude).not.toContain('@AGENTS.md')
      })
    })

    it('retains an AGENTS.md that has hand-authored content (block removed, file kept)', async () => {
      await withTmpRepo(async (tmp) => {
        await seedLegacy(tmp, { agentsExtra: '# My own notes\n\nkeep me\n\n' })

        await writeAgentFiles()

        // File retained with hand content; the infra-kit block is stripped.
        expect(fs.existsSync(path.join(tmp, 'AGENTS.md'))).toBe(true)
        const agents = fs.readFileSync(path.join(tmp, 'AGENTS.md'), 'utf-8')

        expect(agents).toContain('# My own notes')
        expect(agents).toContain('keep me')
        expect(agents).not.toContain(ROOT_MARKER_START)
        expect(backupsIn(tmp, 'AGENTS.md')).toHaveLength(0)
      })
    })

    it('leaves an AGENTS.md with no infra-kit block untouched (not ours)', async () => {
      await withTmpRepo(async (tmp) => {
        const handAuthored = '# AGENTS\n\nentirely hand-written, no markers\n'

        writeFile(path.join(tmp, 'AGENTS.md'), handAuthored)

        await writeAgentFiles()

        expect(fs.readFileSync(path.join(tmp, 'AGENTS.md'), 'utf-8')).toBe(handAuthored)
        expect(backupsIn(tmp, 'AGENTS.md')).toHaveLength(0)
      })
    })

    it('is idempotent after migration — a second run finds nothing left to migrate', async () => {
      await withTmpRepo(async (tmp) => {
        await seedLegacy(tmp)
        await writeAgentFiles()

        const second = await writeAgentFiles()

        expect(
          second.written.every((w) => {
            return w.action === 'unchanged'
          }),
        ).toBe(true)
      })
    })
  })

  it('does not touch a pre-existing .cursor/rules file — infra-kit no longer supports Cursor rules', async () => {
    await withTmpRepo(async (tmp) => {
      const cursorPath = path.join(tmp, '.cursor', 'rules', 'infra-kit.mdc')
      // Even a file that carries our managed block is left completely alone now.
      const existing = `---\ndescription: x\n---\n${ROOT_MARKER_START}\n# infra-kit\nold body\n${ROOT_MARKER_END}\n`

      writeFile(cursorPath, existing)

      await writeAgentFiles()

      // Untouched: same content, no deletion.
      expect(fs.readFileSync(cursorPath, 'utf-8')).toBe(existing)
    })
  })
})
