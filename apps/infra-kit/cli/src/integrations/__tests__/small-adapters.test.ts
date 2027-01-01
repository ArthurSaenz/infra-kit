import { beforeEach, describe, expect, it, vi } from 'vitest'

import { readCallerAccount, readSsmParameter } from 'src/integrations/aws'
import {
  CLAUDE_COMMAND_TEXT,
  addMarketplace,
  installPlugin,
  probeClaude,
  updateMarketplace,
  updatePlugin,
  updatePluginSilently,
} from 'src/integrations/claude'
import type { ClaudeCommand, ClaudeRunner } from 'src/integrations/claude'
import type { FakeCommandOptions, FakeCommandResult } from 'src/integrations/git/__tests__/zx-command-mock'
import { openInGithubDesktop } from 'src/integrations/github-desktop'
import { installWorkspace } from 'src/integrations/pnpm'

/** The exact command lines of the adapters that hold one or two calls each. */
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

describe('aws', () => {
  it('reads the caller account and a parameter, trimmed', async () => {
    shell.answer = { stdout: '123456789012\n' }

    expect(await readCallerAccount()).toBe('123456789012')
    expect(await readSsmParameter('/hulyo/environment')).toBe('123456789012')

    expect(shell.calls).toEqual([
      { command: 'aws sts get-caller-identity --query Account --output text', options: { quiet: true } },
      {
        command: 'aws ssm get-parameter --name /hulyo/environment --query Parameter.Value --output text',
        options: { quiet: true },
      },
    ])
  })
})

describe('pnpm and GitHub Desktop', () => {
  it('installs in the given directory and relays the errors', async () => {
    await installWorkspace('/wt')

    expect(shell.calls).toEqual([{ command: 'pnpm install', options: { cwd: '/wt' } }])
  })

  it('opens the checkout, then waits', async () => {
    await openInGithubDesktop('/wt')

    expect(shell.calls).toEqual([
      { command: 'github /wt', options: {} },
      { command: 'sleep 5', options: {} },
    ])
  })
})

describe('claude', () => {
  it('sends one argv per verb, with the project as the directory where it decides the record', () => {
    const commands: ClaudeCommand[] = []

    const run: ClaudeRunner = (command) => {
      commands.push(command)

      return { ok: true }
    }

    expect(probeClaude(run)).toBe(true)
    addMarketplace(run)
    updateMarketplace(run)
    installPlugin('/repo', run)
    updatePlugin('/repo', run)

    expect(commands).toEqual([
      { args: ['--version'] },
      { args: ['plugin', 'marketplace', 'add', 'ArthurSaenz/infra-kit'] },
      { args: ['plugin', 'marketplace', 'update', 'infra-kit'] },
      { args: ['plugin', 'install', 'infra-kit@infra-kit', '--scope', 'project'], cwd: '/repo' },
      { args: ['plugin', 'update', 'infra-kit@infra-kit', '--scope', 'project', '-y'], cwd: '/repo' },
    ])

    expect(CLAUDE_COMMAND_TEXT.installPlugin).toBe('claude plugin install infra-kit@infra-kit --scope project')
  })

  it.each([
    [{ status: 0, signal: null }, 'ok'],
    [{ status: 1, signal: null }, 'failed'],
    [{ status: null, signal: 'SIGTERM' }, 'failed'],
    [{ status: null, signal: null, error: Object.assign(new Error('gone'), { code: 'ENOENT' }) }, 'missing'],
    [{ status: null, signal: null, error: new Error('timed out') }, 'failed'],
  ])('reads the silent update %j as %s', (result, outcome) => {
    const spawn = vi.fn(() => {
      return result
    })

    expect(updatePluginSilently({ projectRoot: '/repo', env: { A: '1' }, timeoutMs: 5, spawn: spawn as never })).toBe(
      outcome,
    )

    expect(spawn).toHaveBeenCalledWith(
      'claude',
      ['plugin', 'update', 'infra-kit@infra-kit', '--scope', 'project', '-y'],
      expect.objectContaining({ cwd: '/repo', env: { A: '1' }, stdio: 'ignore', timeout: 5, windowsHide: true }),
    )
  })
})
