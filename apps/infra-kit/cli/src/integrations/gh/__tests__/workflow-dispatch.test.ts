import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { FakeCommandOptions, FakeCommandResult } from 'src/integrations/git/__tests__/zx-command-mock'

import { dispatchWorkflow, listRunningDeployEnvs } from '../workflow-runs'

const shell = vi.hoisted(() => {
  return { calls: [] as { command: string; options: unknown }[], answer: {} as unknown }
})

vi.mock('zx', async (importOriginal) => {
  const { zxCommandMock } = await import('src/integrations/git/__tests__/zx-command-mock')

  return {
    ...(await importOriginal<typeof import('zx')>()),
    $: zxCommandMock((command: string, options: FakeCommandOptions) => {
      shell.calls.push({ command, options })

      return shell.answer as FakeCommandResult
    }),
  }
})

beforeEach(() => {
  shell.calls = []
  shell.answer = {}
})

describe('dispatchWorkflow', () => {
  it('runs deploy-all for one environment', async () => {
    await dispatchWorkflow({
      workflow: 'deploy-all.yml',
      ref: 'release/v1.2.3',
      inputs: [['environment', 'dev']],
      quiet: true,
    })

    expect(shell.calls).toEqual([
      { command: 'gh workflow run deploy-all.yml --ref release/v1.2.3 -f environment=dev', options: { quiet: true } },
    ])
  })

  it('keeps the order of the inputs', async () => {
    await dispatchWorkflow({
      workflow: 'deploy-selected-services.yml',
      ref: 'dev',
      inputs: [
        ['environment', 'dev'],
        ['client-be', 'true'],
        ['client-fe', 'true'],
        ['skip_terraform_deploy', 'true'],
      ],
      quiet: true,
    })

    expect(shell.calls[0]?.command).toBe(
      'gh workflow run deploy-selected-services.yml --ref dev -f environment=dev -f client-be=true -f client-fe=true -f skip_terraform_deploy=true',
    )
  })

  it('passes the directory and shows the output when asked to', async () => {
    await dispatchWorkflow({ workflow: 'deploy-all.yml', ref: 'main', inputs: [], cwd: '/repo', quiet: false })

    expect(shell.calls[0]?.options).toEqual({ cwd: '/repo', quiet: false })
  })

  it('lets a gh failure through', async () => {
    shell.answer = { throws: new Error('no such workflow') }

    await expect(dispatchWorkflow({ workflow: 'x.yml', ref: 'main', inputs: [], quiet: true })).rejects.toThrow(
      'no such workflow',
    )
  })
})

describe('listRunningDeployEnvs', () => {
  it('reads the environment from each run name, and skips a run without one', async () => {
    shell.answer = {
      stdout: JSON.stringify([{ displayTitle: '01 ⚙️ Deploy all [dev]' }, { displayTitle: 'manual' }, {}]),
    }

    expect(await listRunningDeployEnvs('deploy-all.yml')).toEqual(['dev'])

    expect(shell.calls).toEqual([
      {
        command: 'gh run list --workflow=deploy-all.yml --status=in_progress --json displayTitle',
        options: { quiet: true },
      },
    ])
  })
})
