import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'

import { createBackendRunner } from 'src/dev/backend-runner'
import type { BackendRunnerHooks } from 'src/dev/backend-runner'
import { EventRun } from 'src/dev/event-run'
import { MixedRun } from 'src/dev/mixed-run'
import type { IApiAppConfig } from 'src/dev/runner-types'
import { WebFunctionRun } from 'src/dev/web-function-run'

import { createTempTracker } from './fixtures'

const hooks: BackendRunnerHooks = {
  sink: { write: () => {} },
  childPath: '/nowhere/event-child.mjs',
  capturesOutput: true,
  onFault: () => {},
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
    ['an event package', app('event', HTTP_YML), EventRun, 'runner'],
    ['a web package', app('web'), WebFunctionRun, 'web'],
    ['a mixed package without http events', app('mixed', QUEUE_YML), WebFunctionRun, 'web'],
    ['a mixed package with http events', app('mixed', HTTP_YML), MixedRun, 'both'],
    // MixedRun then fails the start with the parse error.
    ['a mixed package whose manifest does not parse', app('mixed', 'functions: [\n'), MixedRun, 'both'],
  ] as const)('picks the runner of %s', (_label, target, expected, routeOwner) => {
    const runner = createBackendRunner(target, hooks)

    expect(runner).toBeInstanceOf(expected)
    expect(runner.routeOwner).toBe(routeOwner)
    expect(runner.getRegisteredRoutes()).toEqual([])
  })
})
