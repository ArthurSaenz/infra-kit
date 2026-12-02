import { describe, expect, it } from 'vitest'

import { createBackendRunner } from 'src/dev/backend-runner'
import type { BackendRunnerHooks } from 'src/dev/backend-runner'
import type { IApiAppConfig } from 'src/dev/runner-types'
import { ServerlessLocalRun } from 'src/dev/serverless-local-run'
import { WebFunctionRun } from 'src/dev/web-function-run'

const hooks: BackendRunnerHooks = {
  sink: { write: () => {} },
  onRequestLog: () => {},
  onUnexpectedExit: () => {},
}

const app = (runtime: IApiAppConfig['runtime']): IApiAppConfig => {
  return {
    name: 'svc',
    packageName: 'svc-api',
    path: '/repo/apps/svc/api',
    preferredPort: undefined,
    appScopedPort: undefined,
    prefixUrl: runtime === 'event' ? '/api/v1' : '',
    runtime,
  }
}

describe('createBackendRunner', () => {
  it('runs an Event Function package in the in-process emulator, which reloads in place', () => {
    const runner = createBackendRunner(app('event'), hooks)

    expect(runner).toBeInstanceOf(ServerlessLocalRun)
    expect(runner.reloadsInPlace).toBe(true)
  })

  it.each(['web', 'mixed'] as const)(
    'runs a %s package as a Web Function child, which does not reload in place',
    (runtime) => {
      const runner = createBackendRunner(app(runtime), hooks)

      expect(runner).toBeInstanceOf(WebFunctionRun)
      expect(runner.reloadsInPlace).toBe(false)
      expect(runner.getRegisteredRoutes()).toEqual([])
    },
  )
})
