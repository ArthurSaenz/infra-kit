import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import { logger } from 'src/lib/logger'

import { buildEnvLoadFileLines, envLoadMcpTool, shellSingleQuote } from '../env-load'

vi.mock('src/lib/logger', () => {
  return { logger: { warn: vi.fn(), debug: vi.fn() } }
})

describe('shellSingleQuote', () => {
  it('wraps plain values in single quotes', () => {
    expect(shellSingleQuote('dev')).toBe("'dev'")
  })

  it('escapes embedded single quotes using the posix idiom', () => {
    expect(shellSingleQuote("it's")).toBe(String.raw`'it'\''s'`)
  })

  it('handles multiple single quotes', () => {
    expect(shellSingleQuote("a'b'c")).toBe(String.raw`'a'\''b'\''c'`)
  })

  it('wraps empty strings as empty single quotes', () => {
    expect(shellSingleQuote('')).toBe("''")
  })

  it('passes unicode through unchanged', () => {
    expect(shellSingleQuote('café')).toBe("'café'")
  })

  it('does not alter backslashes (single-quoted shell strings treat them literally)', () => {
    expect(shellSingleQuote(String.raw`a\b`)).toBe(String.raw`'a\b'`)
  })
})

describe('buildEnvLoadFileLines', () => {
  const args = {
    pairs: [
      ['A', '1'],
      ['B', '2'],
    ] as Array<[string, string]>,
    config: 'dev',
    project: 'proj',
    projectRoot: '/repo',
    loadedAt: '2026-01-01T00:00:00.000Z',
  }

  it('wraps the body in set -a / set +a and records config/project/projectRoot/loadedAt', () => {
    const lines = buildEnvLoadFileLines(args)

    expect(lines[0]).toBe('set -a')
    expect(lines.at(-1)).toBe('set +a')
    expect(lines).toContain("A='1'")
    expect(lines).toContain("B='2'")
    expect(lines).toContain("INFRA_KIT_ENV='dev'")
    expect(lines).toContain("INFRA_KIT_ENV_CONFIG='dev'")
    expect(lines).toContain("INFRA_KIT_ENV_PROJECT='proj'")
    expect(lines).toContain("INFRA_KIT_ENV_PROJECT_ROOT='/repo'")
    expect(lines).toContain("INFRA_KIT_ENV_LOADED_AT='2026-01-01T00:00:00.000Z'")
  })

  it('exports the purpose-named INFRA_KIT_ENV handle, single-quoted', () => {
    const lines = buildEnvLoadFileLines({ ...args, config: 'arthur' })

    expect(lines).toContain("INFRA_KIT_ENV='arthur'")
  })

  it('emits only assignments between the set -a / set +a pair — nothing is unset', () => {
    const lines = buildEnvLoadFileLines(args)

    expect(
      lines.slice(1, -1).every((line) => {
        return /^[A-Z_]\w*=/.test(line)
      }),
    ).toBe(true)
  })
})

describe('buildEnvLoadFileLines — injection neutralization (single-quoting)', () => {
  const baseArgs = {
    config: 'dev',
    project: 'proj',
    projectRoot: '/repo',
    loadedAt: '2026-01-01T00:00:00.000Z',
  }

  it('single-quotes shell-active values so nothing expands or executes on source', () => {
    const pairs: Array<[string, string]> = [
      ['CMD', 'a$(id)b'],
      ['VAR', 'x$HOME'],
      ['TICK', '`whoami`'],
      ['Q', "it's"],
      ['NL', 'line1\nline2'],
    ]

    const lines = buildEnvLoadFileLines({ ...baseArgs, pairs })

    // Each value line is exactly KEY=<posix-single-quoted value>.
    expect(lines).toContain("CMD='a$(id)b'")
    expect(lines).toContain("VAR='x$HOME'")
    expect(lines).toContain("TICK='`whoami`'")
    expect(lines).toContain(String.raw`Q='it'\''s'`)
    // The newline stays literal inside the single quotes.
    expect(lines).toContain("NL='line1\nline2'")

    // The load-bearing guarantee: no emitted value line carries an unescaped
    // command substitution, backtick, or a double-quote-wrapped value.
    const valueLines = lines.filter((line) => {
      return /^(?:CMD|VAR|TICK|Q|NL)=/.test(line)
    })

    for (const line of valueLines) {
      const value = line.slice(line.indexOf('=') + 1)

      expect(value.startsWith("'")).toBe(true)
      expect(value.endsWith("'")).toBe(true)
      expect(value).not.toMatch(/^"/)
    }
  })
})

describe('buildEnvLoadFileLines — credential filtering', () => {
  const baseArgs = {
    config: 'dev',
    project: 'proj',
    projectRoot: '/repo',
    loadedAt: '2026-01-01T00:00:00.000Z',
  }

  const TOKEN_LITERAL = 'dp.st.dev.NEVER_IN_A_SOURCED_FILE'

  // The ONLY test in this file that feeds credential-bearing pairs, so the module-scoped
  // "warned once" flag is untouched by everything else and the count below is meaningful.
  it('drops DOPPLER_TOKEN / INFRA_KIT_ENV_TOKEN, keeps the scope evidence, and warns exactly once', () => {
    const pairs: Array<[string, string]> = [
      ['DOPPLER_TOKEN', TOKEN_LITERAL],
      ['INFRA_KIT_ENV_TOKEN', TOKEN_LITERAL],
      ['DOPPLER_CONFIG', 'dev'],
      ['DOPPLER_PROJECT', 'proj'],
      ['DOPPLER_ENVIRONMENT', 'dev'],
      ['API_URL', 'https://api.example.com'],
    ]

    const first = buildEnvLoadFileLines({ ...baseArgs, pairs })
    const second = buildEnvLoadFileLines({ ...baseArgs, pairs })

    for (const lines of [first, second]) {
      const file = lines.join('\n')

      expect(file).not.toContain(TOKEN_LITERAL)
      expect(file).not.toContain('DOPPLER_TOKEN=')
      expect(file).not.toContain('INFRA_KIT_ENV_TOKEN=')

      // The scope evidence assertTokenScope and doctor read back — not credentials.
      expect(lines).toContain("DOPPLER_CONFIG='dev'")
      expect(lines).toContain("DOPPLER_PROJECT='proj'")
      expect(lines).toContain("API_URL='https://api.example.com'")
    }

    expect(logger.warn).toHaveBeenCalledOnce()

    const warning = vi.mocked(logger.warn).mock.calls[0]![0] as string

    expect(warning).toContain('DOPPLER_TOKEN')
    expect(warning).not.toContain(TOKEN_LITERAL)
  })
})

describe('env-load output schema — sessionId', () => {
  // A Bash-driven agent inherits the session id but never sees the shell that sources the file;
  // `sessionId` is how it tells which terminal just got the variables — and `null` when none did.
  it('declares sessionId as a nullable string alongside the original fields and configSource', () => {
    expect(Object.keys(envLoadMcpTool.outputSchema)).toEqual([
      'filePath',
      'variableCount',
      'project',
      'config',
      'dopplerConfig',
      'configSource',
      'sessionId',
    ])

    const schema = z.object(envLoadMcpTool.outputSchema)

    const base = {
      filePath: '/f',
      variableCount: 1,
      project: 'p',
      config: 'dev',
      dopplerConfig: 'dev_local',
      configSource: 'argument',
    }

    expect(schema.safeParse({ ...base, sessionId: 'abcd1234' }).success).toBe(true)
    expect(schema.safeParse({ ...base, sessionId: null }).success).toBe(true)
    expect(schema.safeParse(base).success).toBe(false)
  })
})
