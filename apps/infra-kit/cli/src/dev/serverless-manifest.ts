import { EVENT_FUNCTIONS_MANIFEST } from '@slip-stream-kit/config/package-type'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { parse as parseYaml } from 'yaml'

/**
 * Split a `serverless.yml` handler string into the module it names (no extension) and the export.
 *
 * @example
 * splitHandler('dist/handler.ping') // => { filepath: 'dist/handler', exportName: 'ping' }
 */
export const splitHandler = (handler: string): { filepath: string; exportName: string } => {
  const parts = handler.split('.')

  return { filepath: parts[0] ?? '', exportName: parts[1] ?? '' }
}

/** One function of a manifest. Values are as written, so a `${…}` variable is still a string here. */
export interface ServerlessFunction {
  name: string
  handler: string | undefined
  events: unknown[]
  timeout: unknown
  environment: Record<string, unknown>
}

export interface ServerlessManifest {
  /** `provider.timeout`, the default of every function. */
  timeout: unknown
  /** `provider.environment`, given to every function. */
  environment: Record<string, unknown>
  functions: ServerlessFunction[]
}

const toMap = (value: unknown): Record<string, unknown> => {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

/** Read `<appPath>/serverless.yml`. Throws, naming the file, when it is unreadable or `functions` is not a map. */
export const readServerlessManifest = (appPath: string): ServerlessManifest => {
  const file = path.join(appPath, EVENT_FUNCTIONS_MANIFEST)

  let data: unknown

  try {
    data = parseYaml(fs.readFileSync(file, 'utf8'))
  } catch (error) {
    throw new Error(`cannot read ${file}: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
  }

  const { functions, provider } = toMap(data)

  if (functions != null && (typeof functions !== 'object' || Array.isArray(functions))) {
    throw new Error(`cannot read ${file}: \`functions\` must be a map of function names`)
  }

  const { timeout, environment } = toMap(provider)

  return {
    timeout,
    environment: toMap(environment),
    functions: Object.entries(toMap(functions)).map(([name, value]) => {
      const definition = toMap(value)

      return {
        name,
        handler: typeof definition.handler === 'string' ? definition.handler : undefined,
        events: Array.isArray(definition.events) ? definition.events : [],
        timeout: definition.timeout,
        environment: toMap(definition.environment),
      }
    }),
  }
}
