import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { buildEnvClearLines } from 'src/commands/env-clear/env-clear'
import { buildEnvLoadFileLines } from 'src/commands/env-load'

import {
  INFRA_KIT_SESSION_VAR,
  atomicWriteFileSync,
  getCacheRoot,
  getSessionCacheDir,
  liesInEnvLoadScope,
  parseUnsetNamesFromEnvFile,
  parseVarNamesFromEnvFile,
} from '../constants'

const withTmpDir = (fn: (dir: string) => void): void => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'infra-kit-test-'))

  try {
    fn(dir)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

describe('liesInEnvLoadScope', () => {
  const scoped = (dir: string, cwd: string): boolean => {
    const repo = fs.realpathSync(dir)
    const rootFile = path.join(repo, 'env-load.root')

    fs.writeFileSync(rootFile, `${path.join(repo, 'hulyo')}\n${path.join(repo, 'hulyo-worktrees')}\n`)
    fs.mkdirSync(path.join(repo, cwd), { recursive: true })

    return liesInEnvLoadScope(rootFile, path.join(repo, cwd))
  }

  it('is in scope at a listed root and under it', () => {
    withTmpDir((dir) => {
      expect(scoped(dir, 'hulyo')).toBe(true)
      expect(scoped(dir, 'hulyo/apps/web')).toBe(true)
      expect(scoped(dir, 'hulyo-worktrees/feature/x')).toBe(true)
    })
  })

  it('is out of scope in another repo, including one whose name extends a root', () => {
    withTmpDir((dir) => {
      expect(scoped(dir, 'travelist')).toBe(false)
      expect(scoped(dir, 'hulyo-b')).toBe(false)
    })
  })

  it('is in scope everywhere when there is no sidecar (a load written before it existed)', () => {
    withTmpDir((dir) => {
      expect(liesInEnvLoadScope(path.join(dir, 'env-load.root'), dir)).toBe(true)
    })
  })
})

describe('parseVarNamesFromEnvFile', () => {
  it('returns empty array when file does not exist', () => {
    expect(parseVarNamesFromEnvFile('/nonexistent/path/env.sh')).toEqual([])
  })

  it('extracts var names from a standard env file', () => {
    withTmpDir((dir) => {
      const file = path.join(dir, 'env.sh')

      fs.writeFileSync(file, 'FOO=bar\nBAZ=qux\n')
      expect(parseVarNamesFromEnvFile(file)).toEqual(['FOO', 'BAZ'])
    })
  })

  it('skips `set -a` / `set +a` shell directives', () => {
    withTmpDir((dir) => {
      const file = path.join(dir, 'env.sh')

      fs.writeFileSync(file, 'set -a\nFOO=bar\nset +a\n')
      expect(parseVarNamesFromEnvFile(file)).toEqual(['FOO'])
    })
  })

  it('handles values that contain = characters', () => {
    withTmpDir((dir) => {
      const file = path.join(dir, 'env.sh')

      fs.writeFileSync(file, 'CONNECTION_STRING=host=db;user=admin\nFOO=bar\n')
      expect(parseVarNamesFromEnvFile(file)).toEqual(['CONNECTION_STRING', 'FOO'])
    })
  })

  it('skips blank lines and lines that do not match KEY= prefix', () => {
    withTmpDir((dir) => {
      const file = path.join(dir, 'env.sh')

      fs.writeFileSync(file, '\n# comment\nFOO=1\n\nunset BAR\nBAZ=2\n')
      expect(parseVarNamesFromEnvFile(file)).toEqual(['FOO', 'BAZ'])
    })
  })

  it('accepts numerics and underscores in the name but rejects names starting with digits', () => {
    withTmpDir((dir) => {
      const file = path.join(dir, 'env.sh')

      fs.writeFileSync(file, 'API_KEY_2=a\n2FOO=b\n_INTERNAL=c\n')
      expect(parseVarNamesFromEnvFile(file)).toEqual(['API_KEY_2', '_INTERNAL'])
    })
  })

  it('does not surface KEY=-looking lines embedded inside a multiline single-quoted value', () => {
    withTmpDir((dir) => {
      const file = path.join(dir, 'env.sh')

      // A multiline secret value (e.g. a PEM key) whose body contains a line that
      // looks like an assignment must NOT yield a spurious var name to unset.
      fs.writeFileSync(file, "set -a\nPRIVATE_KEY='line1\nNOT_A_VAR=evil\nline3'\nFOO=bar\nset +a\n")
      expect(parseVarNamesFromEnvFile(file)).toEqual(['PRIVATE_KEY', 'FOO'])
    })
  })

  it('handles a single-quoted value containing the escaped-quote idiom', () => {
    withTmpDir((dir) => {
      const file = path.join(dir, 'env.sh')

      // shellSingleQuote("it's") => 'it'\''s' — quote state must end balanced so
      // the following assignment is still detected.
      fs.writeFileSync(file, "GREETING='it'\\''s'\nNEXT=ok\n")
      expect(parseVarNamesFromEnvFile(file)).toEqual(['GREETING', 'NEXT'])
    })
  })
})

describe('parseUnsetNamesFromEnvFile', () => {
  it('returns empty array when file does not exist', () => {
    expect(parseUnsetNamesFromEnvFile('/nonexistent/path/env.sh')).toEqual([])
  })

  it('yields every name a real env-clear.sh unsets', () => {
    withTmpDir((dir) => {
      const file = path.join(dir, 'env-clear.sh')

      fs.writeFileSync(file, `${buildEnvClearLines(['JIRA_TOKEN', 'JIRA_EMAIL']).join('\n')}\n`)

      expect(parseUnsetNamesFromEnvFile(file)).toEqual([
        'JIRA_TOKEN',
        'JIRA_EMAIL',
        'INFRA_KIT_ENV',
        'INFRA_KIT_ENV_CONFIG',
        'INFRA_KIT_ENV_PROJECT',
        'INFRA_KIT_ENV_PROJECT_ROOT',
        'INFRA_KIT_ENV_LOADED_AT',
      ])

      expect(parseVarNamesFromEnvFile(file)).toEqual([])
    })
  })

  const writeRealLoadFile = (dir: string): string => {
    const file = path.join(dir, 'env-load.sh')

    const lines = buildEnvLoadFileLines({
      pairs: [['JIRA_TOKEN', 'secret']],
      config: 'dev',
      project: 'proj',
      projectRoot: dir,
      loadedAt: '2026-09-15T00:00:00.000Z',
    })

    fs.writeFileSync(file, `${lines.join('\n')}\n`)

    return file
  }

  it('yields nothing for a real env-load.sh — its assignments are never read as unsets', () => {
    withTmpDir((dir) => {
      expect(parseUnsetNamesFromEnvFile(writeRealLoadFile(dir))).toEqual([])
    })
  })

  it('strips CRLF line endings', () => {
    withTmpDir((dir) => {
      const file = path.join(dir, 'env-clear.sh')

      fs.writeFileSync(file, 'unset FOO\r\nunset BAR\r\n')
      expect(parseUnsetNamesFromEnvFile(file)).toEqual(['FOO', 'BAR'])
    })
  })

  it('does not match an `unset X` continuation line inside a single-quoted value', () => {
    withTmpDir((dir) => {
      const file = path.join(dir, 'env-load.sh')

      fs.writeFileSync(file, "set -a\nNOTES='first line\nunset SHOULD_STAY\nlast line'\nunset REAL\nset +a\n")
      expect(parseUnsetNamesFromEnvFile(file)).toEqual(['REAL'])
      expect(parseVarNamesFromEnvFile(file)).toEqual(['NOTES'])
    })
  })

  it('ignores lines that only start with the word', () => {
    withTmpDir((dir) => {
      const file = path.join(dir, 'env.sh')

      fs.writeFileSync(file, 'unset FOO BAR\nunset\nunsettled=1\n# unset NOPE\nunset OK\n')
      expect(parseUnsetNamesFromEnvFile(file)).toEqual(['OK'])
    })
  })
})

describe('getSessionCacheDir', () => {
  let originalSession: string | undefined
  let originalXdg: string | undefined

  beforeEach(() => {
    originalSession = process.env[INFRA_KIT_SESSION_VAR]
    originalXdg = process.env.XDG_CACHE_HOME
  })

  afterEach(() => {
    if (originalSession === undefined) {
      delete process.env[INFRA_KIT_SESSION_VAR]
    } else {
      process.env[INFRA_KIT_SESSION_VAR] = originalSession
    }

    if (originalXdg === undefined) {
      delete process.env.XDG_CACHE_HOME
    } else {
      process.env.XDG_CACHE_HOME = originalXdg
    }
  })

  it('throws with actionable message when INFRA_KIT_SESSION is unset', () => {
    delete process.env[INFRA_KIT_SESSION_VAR]

    expect(() => {
      return getSessionCacheDir()
    }).toThrow(/INFRA_KIT_SESSION/)
  })

  it('uses XDG_CACHE_HOME when set', () => {
    process.env[INFRA_KIT_SESSION_VAR] = 'abc123'
    process.env.XDG_CACHE_HOME = '/custom/cache'
    expect(getSessionCacheDir()).toBe('/custom/cache/infra-kit/abc123')
  })

  it('falls back to ~/.cache/infra-kit/<session> when XDG_CACHE_HOME is unset', () => {
    process.env[INFRA_KIT_SESSION_VAR] = 'xyz'
    delete process.env.XDG_CACHE_HOME
    expect(getSessionCacheDir()).toBe(path.join(os.homedir(), '.cache', 'infra-kit', 'xyz'))
  })

  it('getCacheRoot treats empty XDG_CACHE_HOME as unset', () => {
    process.env.XDG_CACHE_HOME = ''
    expect(getCacheRoot()).toBe(path.join(os.homedir(), '.cache', 'infra-kit'))
  })
})

describe('atomicWriteFileSync', () => {
  it('writes content with the requested mode', () => {
    withTmpDir((dir) => {
      const file = path.join(dir, 'secret.sh')

      atomicWriteFileSync(file, 'HELLO=world\n', 0o600)
      expect(fs.readFileSync(file, 'utf-8')).toBe('HELLO=world\n')

      const mode = fs.statSync(file).mode & 0o777

      expect(mode).toBe(0o600)
    })
  })

  it('leaves no temp file behind after a successful write', () => {
    withTmpDir((dir) => {
      const file = path.join(dir, 'secret.sh')

      atomicWriteFileSync(file, 'X=1\n', 0o600)

      const leftovers = fs.readdirSync(dir).filter((name) => {
        return name.includes('.tmp.')
      })

      expect(leftovers).toEqual([])
    })
  })

  it('overwrites an existing file', () => {
    withTmpDir((dir) => {
      const file = path.join(dir, 'secret.sh')

      fs.writeFileSync(file, 'OLD=1\n', { mode: 0o600 })
      atomicWriteFileSync(file, 'NEW=2\n', 0o600)
      expect(fs.readFileSync(file, 'utf-8')).toBe('NEW=2\n')
    })
  })

  // Regression: the rename used to land on the link, turning a dotfiles-managed file into a detached copy.
  it('writes through a symlink, keeping the link and updating its target', () => {
    withTmpDir((dir) => {
      const target = path.join(dir, 'dotfiles.json')
      const link = path.join(dir, 'link.json')

      fs.writeFileSync(target, 'old', { mode: 0o640 })
      fs.symlinkSync(target, link)

      atomicWriteFileSync(link, 'new')

      expect(fs.lstatSync(link).isSymbolicLink()).toBe(true)
      expect(fs.readFileSync(target, 'utf-8')).toBe('new')
      expect(fs.statSync(target).mode & 0o777).toBe(0o640)
    })
  })
})
