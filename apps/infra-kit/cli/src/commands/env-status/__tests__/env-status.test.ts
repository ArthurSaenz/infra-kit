import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { buildEnvClearLines } from 'src/commands/env-clear/env-clear'
import { buildEnvLoadFileLines } from 'src/commands/env-load/env-load'
import { INFRA_KIT_ENV_CONFIG_VAR, INFRA_KIT_ENV_PROJECT_VAR, INFRA_KIT_SESSION_VAR } from 'src/lib/constants'
import { logger } from 'src/lib/logger'
import { applySessionEnv } from 'src/lib/session-env'
import { resetSessionEnvForTests } from 'src/lib/session-env/session-env'

import { envStatus } from '../env-status'

vi.mock('src/lib/logger', () => {
  return { logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn() } }
})

// Pure local introspection: env-status must NOT call Doppler. If it did, importing
// this mock-free test (no doppler mock) and running offline would hang/throw — the
// fact these tests pass is itself the regression guard for the de-Doppler change.

const ORIGINAL_ENV = { ...process.env }
let cacheRoot: string

beforeEach(() => {
  cacheRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ik-envstatus-'))
  process.env.XDG_CACHE_HOME = cacheRoot
  process.env[INFRA_KIT_SESSION_VAR] = 'sess-status'
  delete process.env[INFRA_KIT_ENV_CONFIG_VAR]
  delete process.env[INFRA_KIT_ENV_PROJECT_VAR]
  vi.mocked(logger.info).mockClear()
  resetSessionEnvForTests()
})

afterEach(() => {
  process.env = { ...ORIGINAL_ENV }
  resetSessionEnvForTests()
  fs.rmSync(cacheRoot, { recursive: true, force: true })
})

describe('envStatus', () => {
  it('reports nothing loaded when no config is in the environment', async () => {
    const { structuredContent } = await envStatus()

    expect(structuredContent.sessionConfig).toBeNull()
    expect(structuredContent.sessionLoadedCount).toBe(0)
    expect(vi.mocked(logger.info).mock.calls.at(-1)?.[0]).toBe('  This shell: no env loaded (session: sess-status)\n')
  })

  it('reports the loaded config and project', async () => {
    process.env[INFRA_KIT_ENV_CONFIG_VAR] = 'dev'
    process.env[INFRA_KIT_ENV_PROJECT_VAR] = 'my-project'

    const { structuredContent } = await envStatus()

    expect(structuredContent.sessionConfig).toBe('dev')
    expect(structuredContent.sessionProject).toBe('my-project')
    expect(structuredContent).not.toHaveProperty('autoLoaded')
    expect(structuredContent).not.toHaveProperty('cleared')
  })
})

describe('envStatus — the shell versus the session file', () => {
  const writeSessionFile = (name: string, lines: string[]): void => {
    const dir = path.join(cacheRoot, 'infra-kit', 'sess-status')

    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, name), `${lines.join('\n')}\n`)
  }

  const writeLoad = (config: string): void => {
    writeSessionFile(
      'env-load.sh',
      buildEnvLoadFileLines({
        pairs: [['IK_STATUS_FOO', 'x']],
        config,
        project: 'p',
        projectRoot: '/repo',
        loadedAt: `2026-01-01T00:00:00.000Z-${config}`,
      }),
    )
  }

  const logged = (): string => {
    return vi.mocked(logger.info).mock.calls.flat().join('\n')
  }

  /** What sourcing the file does to the shell: the next CLI process starts with the vars in place. */
  const sourceIntoShell = (): void => {
    applySessionEnv()
    resetSessionEnvForTests()
  }

  it('a load the shell never sourced is not reported as loaded in it', async () => {
    writeLoad('dev')
    applySessionEnv()

    const { structuredContent } = await envStatus()

    expect(structuredContent).toMatchObject({
      sessionConfig: 'dev',
      sessionLoadedCount: 6,
      shellConfig: null,
      shellLoadedCount: 0,
    })

    expect(logged()).toContain('This shell: no env loaded')
    expect(logged()).toContain('env-load -c dev')
  })

  it('a sourced load reports the shell as loaded, with no drift line', async () => {
    writeLoad('dev')
    sourceIntoShell()
    applySessionEnv()

    const { structuredContent } = await envStatus()

    expect(structuredContent).toMatchObject({ shellConfig: 'dev', shellLoadedCount: 6 })
    expect(logged()).not.toContain('infra-kit commands')
  })

  it('names both envs when the shell holds an older load', async () => {
    writeLoad('dev')
    sourceIntoShell()
    writeLoad('arthur')
    applySessionEnv()

    const { structuredContent } = await envStatus()

    expect(structuredContent).toMatchObject({ sessionConfig: 'arthur', shellConfig: 'dev' })
    expect(logged()).toContain('env-load -c arthur')
  })

  it('warns when the env was cleared for commands but the shell still has it', async () => {
    writeLoad('dev')
    sourceIntoShell()
    fs.rmSync(path.join(cacheRoot, 'infra-kit', 'sess-status', 'env-load.sh'))
    writeSessionFile('env-clear.sh', buildEnvClearLines(['IK_STATUS_FOO']))
    applySessionEnv()

    const { structuredContent } = await envStatus()

    expect(structuredContent).toMatchObject({ sessionConfig: null, shellConfig: 'dev', shellLoadedCount: 6 })
    expect(logged()).toContain('this shell still has dev')
  })
})
