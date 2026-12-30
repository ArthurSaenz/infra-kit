import { hasHttpEvents } from './discovery.js'
import { EventRun } from './event-run.js'
import type { EventRunOptions } from './event-run.js'
import { MixedRun } from './mixed-run.js'
import type { BackendRunner, IApiAppConfig } from './runner-types.js'
import { WebFunctionRun } from './web-function-run.js'

/** What the dev-server hands every runner: where output goes and what to call back. */
export type BackendRunnerHooks = Pick<
  EventRunOptions,
  'sink' | 'childPath' | 'capturesOutput' | 'onRequestLog' | 'onFault' | 'onUnexpectedExit'
>

/** The runner for one app, chosen by its runtime. The only place in dev that reads `app.runtime`. */
export const createBackendRunner = (app: IApiAppConfig, hooks: BackendRunnerHooks): BackendRunner => {
  const common = { appPath: app.path, tag: `${app.name}/api`, port: app.preferredPort, ...hooks }

  if (app.runtime === 'event') return new EventRun({ ...common, appName: app.name, prefixUrl: app.prefixUrl })

  // An unreadable `serverless.yml` counts as having `http` events: `MixedRun` then fails the start with the parse
  // error, instead of silently serving only the Web Function.
  if (app.runtime === 'mixed' && hasHttpEvents(app.path) !== false) {
    return new MixedRun({ ...common, appName: app.name })
  }

  return new WebFunctionRun(common)
}
