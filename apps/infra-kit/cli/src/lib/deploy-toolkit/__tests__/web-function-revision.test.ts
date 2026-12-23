import type { WebFunctionProbe } from '@slip-stream-kit/config'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { probeRevision, publishRevision, readEndpointRevision, routeEndpoint } from '../web-function-revision'
import type { WebFunctionSteps } from '../web-function-revision'

let dir: string

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'web-function-revision-'))
})

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true })
})

/** Records every aws argv; `answers` maps an argv prefix to the stdout a capture returns. */
const fakeSteps = (answers: Record<string, string> = {}) => {
  const calls: string[][] = []
  const attempts: number[] = []

  const steps: WebFunctionSteps = {
    aws: async (args) => {
      calls.push(args)
    },
    awsCapture: async (args) => {
      calls.push(args)

      const key = Object.keys(answers).find((prefix) => {
        return args.join(' ').startsWith(prefix)
      })

      return key === undefined ? '' : answers[key]!
    },
    // Up to three tries, no waits: enough to show a retried success and a final failure.
    retry: async (description, fn) => {
      const attempt = async (number: number): Promise<Awaited<ReturnType<typeof fn>>> => {
        attempts.push(number)

        try {
          return await fn()
        } catch (error) {
          if (number >= 3) throw new Error(`${description} failed after 3 attempts: ${(error as Error).message}`)

          return attempt(number + 1)
        }
      }

      return attempt(1)
    },
    log: () => {},
  }

  return { steps, calls, attempts }
}

describe('publishRevision', () => {
  it('uploads, reads the version, creates the revision from 0600 file:// JSON, and waits until it is active', async () => {
    const { steps, calls } = fakeSteps({
      's3api head-object': 'v-7\n',
      'lambda-web create-web-function-revision': 'rev-1\n',
    })

    const serviceConfig = { executionRoleArn: 'arn:role', environmentVariables: { DB_PASSWORD: 'hunter2-secret' } }

    const revisionId = await publishRevision(
      {
        bucket: 'code-bucket',
        functionName: 'web-dev',
        buildId: 'abcdef123456',
        zipFile: '/work/web.zip',
        runtime: 'nodejs24.x',
        serviceConfig,
        dir,
      },
      steps,
    )

    expect(revisionId).toBe('rev-1')

    const key = calls[0]![3]!.replace('s3://code-bucket/', '')

    expect(key).toMatch(/^web-dev\/abcdef123456-\d+\.zip$/)
    expect(calls[0]).toEqual(['s3', 'cp', '/work/web.zip', `s3://code-bucket/${key}`])

    expect(calls[1]).toEqual([
      's3api',
      'head-object',
      '--bucket',
      'code-bucket',
      '--key',
      key,
      '--query',
      'VersionId',
      '--output',
      'text',
    ])

    const buildFile = path.join(dir, 'build-config.json')
    const serviceFile = path.join(dir, 'service-config.json')

    expect(calls[2]).toEqual([
      'lambda-web',
      'create-web-function-revision',
      '--function-name',
      'web-dev',
      '--description',
      'abcdef123456',
      '--build-config',
      `file://${buildFile}`,
      '--service-config',
      `file://${serviceFile}`,
      '--query',
      'revisionId',
      '--output',
      'text',
    ])

    expect(calls[3]).toEqual([
      'lambda-web',
      'wait',
      'web-function-revision-active',
      '--function-name',
      'web-dev',
      '--revision-id',
      'rev-1',
    ])

    expect(JSON.parse(await fs.readFile(buildFile, 'utf-8'))).toEqual({
      codeConfig: { s3Object: { bucket: 'code-bucket', key, versionId: 'v-7' } },
      runtimeConfig: { runtime: 'nodejs24.x' },
    })

    expect(JSON.parse(await fs.readFile(serviceFile, 'utf-8'))).toEqual(serviceConfig)

    for (const file of [buildFile, serviceFile]) {
      expect((await fs.stat(file)).mode & 0o777).toBe(0o600)
    }

    expect(calls.flat().join(' ')).not.toContain('hunter2-secret')
  })
})

describe('routeEndpoint', () => {
  it('sends all traffic to the revision, then waits for the endpoint', async () => {
    const { steps, calls } = fakeSteps()

    await routeEndpoint({ functionName: 'web-dev', endpointName: 'probe', revisionId: 'rev-1' }, steps)

    expect(calls).toEqual([
      [
        'lambda-web',
        'update-web-function-endpoint',
        '--function-name',
        'web-dev',
        '--endpoint-name',
        'probe',
        '--revision-weights',
        '[{"revisionId":"rev-1","weight":100}]',
      ],
      ['lambda-web', 'wait', 'web-function-endpoint-updated', '--function-name', 'web-dev', '--endpoint-name', 'probe'],
    ])
  })
})

describe('readEndpointRevision', () => {
  it('parses the revision weights the endpoint serves', async () => {
    const { steps, calls } = fakeSteps({
      'lambda-web get-web-function-endpoint':
        '[{"revisionId":"rev-0","weight":90},{"revisionId":"rev-x","weight":10}]\n',
    })

    expect(await readEndpointRevision({ functionName: 'web-dev', endpointName: 'public' }, steps)).toEqual([
      { revisionId: 'rev-0', weight: 90 },
      { revisionId: 'rev-x', weight: 10 },
    ])

    expect(calls[0]).toEqual([
      'lambda-web',
      'get-web-function-endpoint',
      '--function-name',
      'web-dev',
      '--endpoint-name',
      'public',
      '--query',
      'revisionWeights',
      '--output',
      'json',
    ])
  })

  it('reads an endpoint with no weights as serving nothing', async () => {
    const { steps } = fakeSteps({ 'lambda-web get-web-function-endpoint': 'null\n' })

    expect(await readEndpointRevision({ functionName: 'web-dev', endpointName: 'public' }, steps)).toEqual([])
  })
})

describe('probeRevision', () => {
  const probeAnswering = (answers: { status: number; body: string }[]) => {
    const paths: string[] = []

    const probe: WebFunctionProbe = {
      get: async (urlPath) => {
        paths.push(urlPath)

        return answers.length > 1 ? answers.shift()! : answers[0]!
      },
    }

    return { probe, paths }
  }

  it('retries until /__health reports the new buildId, then runs verify once', async () => {
    const { steps, attempts } = fakeSteps()

    const { probe, paths } = probeAnswering([
      { status: 503, body: '' },
      { status: 200, body: '{"buildId":"old000000000"}' },
      { status: 200, body: '{"buildId":"abcdef123456"}' },
    ])

    const verified: WebFunctionProbe[] = []

    await probeRevision(
      {
        probe,
        buildId: 'abcdef123456',
        verify: async (given) => {
          verified.push(given)
        },
      },
      steps,
    )

    expect(attempts).toEqual([1, 2, 3])
    expect(paths).toEqual(['/__health', '/__health', '/__health'])
    expect(verified).toEqual([probe])
  })

  it('fails on a buildId that never matches, without running verify', async () => {
    const { steps } = fakeSteps()
    const { probe } = probeAnswering([{ status: 200, body: '{"buildId":"old000000000"}' }])
    let verifyRuns = 0

    await expect(
      probeRevision(
        {
          probe,
          buildId: 'abcdef123456',
          verify: async () => {
            verifyRuns += 1
          },
        },
        steps,
      ),
    ).rejects.toThrow('probe reports buildId old000000000, expected abcdef123456')

    expect(verifyRuns).toBe(0)
  })

  it('fails when verify keeps throwing after a healthy answer', async () => {
    const { steps, attempts } = fakeSteps()
    const { probe } = probeAnswering([{ status: 200, body: '{"buildId":"abcdef123456"}' }])

    await expect(
      probeRevision(
        {
          probe,
          buildId: 'abcdef123456',
          verify: () => {
            return Promise.reject(new Error('catalog answered 500'))
          },
        },
        steps,
      ),
    ).rejects.toThrow('probe the new revision failed after 3 attempts: catalog answered 500')

    expect(attempts).toEqual([1, 2, 3])
  })
})
