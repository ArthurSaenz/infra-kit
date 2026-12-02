import type { DevLogSink } from './log-sink.js'
import type { BackendRunner, IApiAppConfig } from './runner-types.js'
import { ServerlessLocalRun } from './serverless-local-run.js'
import type { IServerConfig } from './serverless-local-run.js'
import { WebFunctionRun } from './web-function-run.js'

/** What the dev-server hands every runner: where output goes and what to call back. */
export interface BackendRunnerHooks {
  sink: Pick<DevLogSink, 'write'>
  /** Per-request sink of the in-process emulator. A Web Function child has no such hook. */
  onRequestLog: NonNullable<IServerConfig['onRequestLog']>
  /** A Web Function child died after it served, without `close()`. */
  onUnexpectedExit: (detail: string) => void
}

/**
 * Whether the runner {@link createBackendRunner} builds for `app` reloads in place. For a target that has no
 * runner yet, such as a boot-failed app awaiting its retry.
 */
export const reloadsInPlaceFor = (app: Pick<IApiAppConfig, 'runtime'>): boolean => {
  return app.runtime === 'event'
}

/** The runner for one app, chosen by its runtime. The only place in dev that reads `app.runtime`. */
export const createBackendRunner = (app: IApiAppConfig, hooks: BackendRunnerHooks): BackendRunner => {
  if (!reloadsInPlaceFor(app)) {
    return new WebFunctionRun({
      appPath: app.path,
      tag: `${app.name}/api`,
      port: app.preferredPort,
      sink: hooks.sink,
      onUnexpectedExit: hooks.onUnexpectedExit,
    })
  }

  // No `process.chdir` here: `ServerlessLocalRun` reads `serverless.yml` and imports the
  // compiled handler from `controllersPath` (absolute), so the runner never mutates cwd —
  // which is what makes concurrent boot/restart safe.
  return new ServerlessLocalRun({
    controllersPath: app.path,
    prefixUrl: app.prefixUrl,
    port: app.preferredPort,
    appName: app.name,
    // Claims every line this app's handlers emit — `console.log`, Powertools, a dependency's banner —
    // for `<app>/api`, via an AsyncLocalStorage context entered in the request's `onRequest` hook and
    // around the handler module's import.
    //
    // Without it NOTHING attributes: the backend is in-process and multi-app, so a raw stdout write
    // says nothing about which app produced it, and every handler line falls into the runner's
    // fallback bucket. The app's row then counts zero errors no matter how loudly its handler fails —
    // which, with no log tail on screen, means the panel reports a healthy app that is broken.
    serviceTag: `${app.name}/api`,
    // Route live request traffic into the renderer's tagged, timestamped tail (`<app>/api …`).
    // This is the structured seam — independent of the legacy `DEV_SERVER_REQUEST_LOG` raw line —
    // so the app name is threaded in-process and never leaked to spawned turbo/vite children.
    onRequestLog: hooks.onRequestLog,
  })
}
