import { hasHttpEvents } from './discovery.js'
import type { DevLogSink } from './log-sink.js'
import { MixedRun } from './mixed-run.js'
import type { BackendRunner, IApiAppConfig } from './runner-types.js'
import { ServerlessLocalRun } from './serverless-local-run.js'
import type { IServerConfig } from './serverless-local-run.js'
import { WebFunctionRun } from './web-function-run.js'

/** What the dev-server hands every runner: where output goes and what to call back. */
export interface BackendRunnerHooks {
  sink: Pick<DevLogSink, 'write'>
  /** Per-request sink of the in-process emulator. A Web Function child on its own has no such hook. */
  onRequestLog: NonNullable<IServerConfig['onRequestLog']>
  /** A Web Function child died after it served, without `close()`. */
  onUnexpectedExit: (detail: string) => void
}

/**
 * The flags of the runner {@link createBackendRunner} builds for `app`. For a target that has no runner yet, such
 * as a boot-failed app awaiting its retry. Never throws.
 */
export const runnerTraitsFor = (
  app: Pick<IApiAppConfig, 'runtime' | 'path'>,
): Pick<BackendRunner, 'reloadsInPlace' | 'ownsChild'> => {
  if (app.runtime === 'event') return { reloadsInPlace: true, ownsChild: false }

  // An unreadable `serverless.yml` counts as having `http` events: `MixedRun` then fails the start with the parse
  // error, instead of silently serving only the Web Function.
  return { reloadsInPlace: app.runtime === 'mixed' && hasHttpEvents(app.path) !== false, ownsChild: true }
}

/** The runner for one app, chosen by its runtime. The only place in dev that reads `app.runtime`. */
export const createBackendRunner = (app: IApiAppConfig, hooks: BackendRunnerHooks): BackendRunner => {
  const { reloadsInPlace, ownsChild } = runnerTraitsFor(app)

  if (ownsChild) {
    const webOptions = {
      appPath: app.path,
      tag: `${app.name}/api`,
      port: app.preferredPort,
      sink: hooks.sink,
      onUnexpectedExit: hooks.onUnexpectedExit,
    }

    return reloadsInPlace
      ? new MixedRun({ ...webOptions, appName: app.name, onRequestLog: hooks.onRequestLog })
      : new WebFunctionRun(webOptions)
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
