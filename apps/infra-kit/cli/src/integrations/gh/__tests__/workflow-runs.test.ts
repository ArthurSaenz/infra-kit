import { beforeEach, describe, expect, it, vi } from 'vitest'

import { listDispatchRuns } from '../workflow-runs'

const zx = vi.hoisted(() => {
  return {
    stdout: '[]',
    error: null as unknown,
    commands: [] as string[],
  }
})

vi.mock('zx', () => {
  const $ = vi.fn((strings: TemplateStringsArray, ...values: unknown[]) => {
    const command = strings
      .map((part, i) => {
        return i < values.length ? part + String(values[i]) : part
      })
      .join('')

    zx.commands.push(command)

    return zx.error ? Promise.reject(zx.error) : Promise.resolve({ stdout: zx.stdout, exitCode: 0 })
  })

  return { $ }
})

const RUN = {
  databaseId: 101,
  displayTitle: '01 ⚙️ Deploy all [prod]',
  status: 'completed',
  conclusion: 'success',
  headSha: 'abc123',
  createdAt: '2026-12-08T10:00:00Z',
  url: 'https://github.com/org/repo/actions/runs/101',
  attempt: 1,
}

beforeEach(() => {
  zx.stdout = '[]'
  zx.error = null
  zx.commands = []
})

describe('listDispatchRuns', () => {
  it('lists the latest 50 workflow_dispatch runs on the branch with the fields the dedupe reads', async () => {
    zx.stdout = JSON.stringify([RUN])

    await expect(listDispatchRuns('deploy-all.yml', 'main')).resolves.toEqual([RUN])

    expect(zx.commands).toEqual([
      'gh run list --workflow deploy-all.yml --branch main --event workflow_dispatch --limit 50 --json databaseId,displayTitle,status,conclusion,headSha,createdAt,url,attempt',
    ])
  })

  it('throws an OperationError on a gh failure instead of answering an empty list', async () => {
    zx.error = new Error('HTTP 502')

    await expect(listDispatchRuns('deploy-all.yml', 'main')).rejects.toMatchObject({
      name: 'OperationError',
      operation: 'list deploy-all.yml runs on main',
    })
  })
})
