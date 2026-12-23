import process from 'node:process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { deployShadowReport } from 'src/commands/deploy-shadow-report'
import { commandEcho } from 'src/lib/command-echo'

import { buildProgram } from '../program'

// The preAction hook's other leg touches the outside world: the layer-3 seed writes to $HOME.
vi.mock('src/lib/config-bootstrap', () => {
  return { ensureUserProjectConfig: vi.fn(async () => {}) }
})

// The exit code is set by the action and nowhere else, so the command is a stub returning the result
// each case needs. Partial: the json contract imports the output schema from the same module.
vi.mock('src/commands/deploy-shadow-report', async (importOriginal) => {
  const actual = await importOriginal<typeof import('src/commands/deploy-shadow-report')>()

  return { ...actual, deployShadowReport: vi.fn() }
})

const reportMock = vi.mocked(deployShadowReport)

type Report = Awaited<ReturnType<typeof deployShadowReport>>

const stub = (status: 'compared' | 'config-mismatch'): void => {
  reportMock.mockResolvedValue({
    content: [],
    structuredContent: {
      status,
      ok: status === 'compared',
      project: 'hulyo',
      config: status === 'compared' ? 'arthur' : 'dev',
      rows:
        status === 'compared'
          ? [{ key: 'AWS_REGION', status: 'different', source: 'both', winner: 'github-secrets' }]
          : [],
      unwatched: [],
      vite: [],
    },
  } as Report)
}

const run = async (): Promise<void> => {
  await buildProgram().parseAsync(['node', 'infra-kit', 'deploy-shadow-report', 'hulyo', 'arthur'])
}

beforeEach(() => {
  process.exitCode = undefined
  reportMock.mockReset()
})

afterEach(() => {
  process.exitCode = undefined
  commandEcho.reset()
})

describe('deploy-shadow-report action: exit code', () => {
  it('passes the two arguments and stays green on a difference', async () => {
    stub('compared')

    await run()

    expect(reportMock).toHaveBeenCalledWith({ project: 'hulyo', config: 'arthur' })
    expect(process.exitCode).toBeUndefined()
  })

  it('reds the run when the token reads another config', async () => {
    stub('config-mismatch')

    await run()

    expect(process.exitCode).toBe(1)
  })
})
