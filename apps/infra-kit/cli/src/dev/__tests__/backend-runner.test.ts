import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'

import { createBackendRunner, runnerTraitsFor } from 'src/dev/backend-runner'
import type { BackendRunnerHooks } from 'src/dev/backend-runner'
import { MixedRun } from 'src/dev/mixed-run'
import type { IApiAppConfig } from 'src/dev/runner-types'
import { ServerlessLocalRun } from 'src/dev/serverless-local-run'
import { WebFunctionRun } from 'src/dev/web-function-run'

import { createTempTracker } from './fixtures'

const hooks: BackendRunnerHooks = {
  sink: { write: () => {} },
  onRequestLog: () => {},
  onUnexpectedExit: () => {},
}

const temp = createTempTracker()

afterAll(() => {
  temp.cleanup()
})

const HTTP_YML = 'functions:\n  f:\n    handler: dist/h.run\n    events:\n      - http: { method: get, path: x }\n'
const QUEUE_YML = 'functions:\n  f:\n    handler: dist/h.run\n    events:\n      - sqs: arn:q\n'

const app = (runtime: IApiAppConfig['runtime'], yml?: string): IApiAppConfig => {
  const dir = temp.register(fs.mkdtempSync(path.join(os.tmpdir(), 'ik-runner-')))

  if (yml !== undefined) fs.writeFileSync(path.join(dir, 'serverless.yml'), yml)

  return {
    name: 'svc',
    packageName: 'svc-api',
    path: dir,
    preferredPort: undefined,
    appScopedPort: undefined,
    prefixUrl: runtime === 'event' ? '/api/v1' : '',
    runtime,
  }
}

describe('createBackendRunner', () => {
  it.each([
    ['an event package', app('event', HTTP_YML), ServerlessLocalRun, true, false],
    ['a web package', app('web'), WebFunctionRun, false, true],
    ['a mixed package without http events', app('mixed', QUEUE_YML), WebFunctionRun, false, true],
    ['a mixed package with http events', app('mixed', HTTP_YML), MixedRun, true, true],
    // MixedRun then fails the start with the parse error.
    ['a mixed package whose manifest does not parse', app('mixed', 'functions: [\n'), MixedRun, true, true],
  ] as const)('picks the runner of %s', (_label, target, expected, reloadsInPlace, ownsChild) => {
    const runner = createBackendRunner(target, hooks)

    expect(runner).toBeInstanceOf(expected)
    expect(runner).toMatchObject({ reloadsInPlace, ownsChild })
    expect(runnerTraitsFor(target)).toEqual({ reloadsInPlace, ownsChild })
    expect(runner.getRegisteredRoutes()).toEqual([])
  })
})
