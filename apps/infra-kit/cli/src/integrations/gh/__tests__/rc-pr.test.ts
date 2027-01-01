import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { FakeCommandOptions, FakeCommandResult } from 'src/integrations/git/__tests__/zx-command-mock'

import { createRcPR, findMergedRcPR, findOpenRcPR, retitlePR, squashMergePR } from '..'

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

const FIELDS = 'number,state,title,baseRefName,headRefName'

const pr = (number: number, title: string) => {
  return { number, state: 'OPEN', title, baseRefName: 'main', headRefName: 'dev' }
}

beforeEach(() => {
  shell.calls = []
  shell.answer = { stdout: '[]' }
})

describe('the dev → main PR', () => {
  it('finds a merged one by its exact title only', async () => {
    shell.answer = { stdout: JSON.stringify([pr(6, 'Release v1.2.4 (RC)'), pr(7, 'Release v1.2.5 (RC)')]) }

    expect(await findMergedRcPR('Release v1.2.5 (RC)')).toMatchObject({ number: 7 })
    expect(await findMergedRcPR('Release v1.2 (RC)')).toBeNull()
  })

  it('finds the open one whatever its title', async () => {
    expect(await findOpenRcPR()).toBeNull()

    shell.answer = { stdout: JSON.stringify([pr(7, 'stale')]) }

    expect(await findOpenRcPR()).toMatchObject({ number: 7 })
  })

  // No options on purpose: delivery sets the global quiet flag around these calls.
  it('sends these command lines, and leaves the quiet flag to the caller', async () => {
    await findMergedRcPR('t')
    await findOpenRcPR()
    await createRcPR('t')
    await retitlePR(7, 't')
    await squashMergePR(7, { deleteBranch: false })
    await squashMergePR(42, { deleteBranch: true })

    expect(shell.calls).toEqual(
      [
        `gh pr list --head dev --base main --state merged --json ${FIELDS} --limit 20`,
        `gh pr list --head dev --base main --state open --json ${FIELDS} --limit 5`,
        'gh pr create --base main --head dev --title t --body ""',
        'gh pr edit 7 --title t',
        'gh pr merge 7 --squash --admin',
        'gh pr merge 42 --squash --admin --delete-branch',
      ].map((command) => {
        return { command, options: {} }
      }),
    )
  })
})
