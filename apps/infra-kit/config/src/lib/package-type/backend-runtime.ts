import fs from 'node:fs'
import path from 'node:path'

/**
 * How a backend package runs. `event` = Event Functions declared in `serverless.yml`; `web` = one
 * AWS Lambda Web Function (a long-running HTTP server); `mixed` = both in one package.
 */
export type BackendRuntime = 'event' | 'web' | 'mixed'

/** Its presence makes a backend package carry Event Functions. */
export const EVENT_FUNCTIONS_MANIFEST = 'serverless.yml'

/** Its presence makes a backend package carry a Web Function. Deploy bundles this file. */
export const WEB_FUNCTION_SOURCE_ENTRY = 'src/server_controllers/server.ts'

/** The compiled {@link WEB_FUNCTION_SOURCE_ENTRY}; local dev runs this file. */
export const WEB_FUNCTION_DIST_ENTRY = 'dist/server_controllers/server.js'

/**
 * The runtime of the backend package at `packageDir`, read from the two marker files alone, or
 * `null` when it has neither. No config field: the files a package ships are the declaration.
 *
 * @example
 * detectBackendRuntime('/repo/apps/client/api') // => 'event' (only serverless.yml)
 */
export const detectBackendRuntime = (packageDir: string): BackendRuntime | null => {
  const hasEventFunctions = fs.existsSync(path.join(packageDir, EVENT_FUNCTIONS_MANIFEST))
  const hasWebFunction = fs.existsSync(path.join(packageDir, ...WEB_FUNCTION_SOURCE_ENTRY.split('/')))

  if (hasEventFunctions && hasWebFunction) return 'mixed'
  if (hasWebFunction) return 'web'

  return hasEventFunctions ? 'event' : null
}
