import { beforeEach, describe, expect, it, vi } from 'vitest'

import { zxCommandMock } from 'src/integrations/git/__tests__/zx-command-mock'
import type { GitFlow } from 'src/lib/git-flow'

import { returnToIntegrationBranch } from '../cut-release'

const state = vi.hoisted(() => {
  return {
    commands: [] as string[],
    switch: { exitCode: 0, stderr: '' },
    flow: 'dev' as GitFlow | Error,
  }
})

vi.mock('zx', async (importOriginal) => {
  const actual = await importOriginal<typeof import('zx')>()

  return {
    ...actual,
    $: zxCommandMock((command) => {
      state.commands.push(command)

      return command.startsWith('git switch') ? state.switch : {}
    }),
  }
})

vi.mock('src/lib/git-flow', async (importOriginal) => {
  const actual = await importOriginal<typeof import('src/lib/git-flow')>()

  return {
    ...actual,
    resolveGitFlow: () => {
      return state.flow instanceof Error ? Promise.reject(state.flow) : Promise.resolve(state.flow)
    },
  }
})

const loggerMock = vi.hoisted(() => {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
})

vi.mock('src/lib/logger', () => {
  return { logger: loggerMock }
})

describe('returnToIntegrationBranch', () => {
  beforeEach(() => {
    state.commands = []
    state.switch = { exitCode: 0, stderr: '' }
    state.flow = 'dev'
    loggerMock.warn.mockClear()
  })

  it('switches to dev in a "dev" flow repo', async () => {
    await returnToIntegrationBranch()

    expect(state.commands).toEqual(['git switch dev'])
  })

  it('switches to main in a "main" flow repo', async () => {
    state.flow = 'main'

    await returnToIntegrationBranch()

    expect(state.commands).toEqual(['git switch main'])
  })

  // It runs from a `finally`: a throw would replace the run's own error, and the operator needs
  // git's reason (e.g. the worktree that holds the branch) to fix it by hand.
  it("warns with git's reason instead of throwing when the switch is refused", async () => {
    state.switch = { exitCode: 128, stderr: "fatal: 'dev' is already used by worktree at '/wt/dev'\n" }

    await expect(returnToIntegrationBranch()).resolves.toBeUndefined()
    expect(loggerMock.warn).toHaveBeenCalledWith(expect.stringContaining("already used by worktree at '/wt/dev'"))
  })

  it('warns instead of throwing when the git flow cannot be resolved', async () => {
    state.flow = new Error('infra-kit.json does not parse')

    await expect(returnToIntegrationBranch()).resolves.toBeUndefined()
    expect(state.commands).toEqual([])
    expect(loggerMock.warn).toHaveBeenCalledWith(expect.stringContaining('does not parse'))
  })
})
