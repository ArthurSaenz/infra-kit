import { DEFAULT_PREFIX_URL } from './ports.js'
import type { BackendRunner } from './runner-types.js'
import { ServerlessLocalRun } from './serverless-local-run.js'
import type { IServerConfig } from './serverless-local-run.js'
import { readServerlessManifest } from './serverless-manifest.js'
import { WebFunctionRun } from './web-function-run.js'
import type { WebFunctionRunOptions } from './web-function-run.js'

export interface MixedRunOptions extends WebFunctionRunOptions {
  appName: string
  onRequestLog: NonNullable<IServerConfig['onRequestLog']>
}

/** Injectable seams. Both default to the real runners. */
export interface MixedRunDeps {
  createEmulator?: (config: IServerConfig) => BackendRunner
  createWebFunction?: (options: WebFunctionRunOptions) => BackendRunner
}

/**
 * Runs a package that has both `http` Lambdas and a Web Function behind one address. The in-process emulator
 * owns the port and forwards every request its `serverless.yml` routes do not own to the Web Function child.
 */
export class MixedRun implements BackendRunner {
  /** The Lambdas are re-imported into this process; the child is replaced. */
  public readonly reloadsInPlace = true
  public readonly ownsChild = true

  private readonly webFunction: BackendRunner
  private readonly createEmulator: (config: IServerConfig) => BackendRunner
  /** Set only once it listens: closing a fastify that still loads would leave its `start()` pending. */
  private emulator: BackendRunner | null = null
  /** How the child died before `start()` returned; later deaths go to the crash hook. */
  private childExit: string | null = null
  private serving = false
  private closed = false

  constructor(
    private readonly options: MixedRunOptions,
    deps: MixedRunDeps = {},
  ) {
    const { appPath, tag, sink } = options

    this.createEmulator =
      deps.createEmulator ??
      ((config) => {
        return new ServerlessLocalRun(config)
      })

    const createWebFunction =
      deps.createWebFunction ??
      ((webOptions: WebFunctionRunOptions) => {
        return new WebFunctionRun(webOptions)
      })

    this.webFunction = createWebFunction({
      appPath,
      tag,
      sink,
      // The configured port belongs to the address the user opens, and the emulator holds that one.
      port: undefined,
      onUnexpectedExit: (detail) => {
        if (this.serving) options.onUnexpectedExit?.(detail)
        else this.childExit = detail
      },
    })
  }

  public async start(): Promise<number> {
    const { appPath, appName, tag, port, onRequestLog } = this.options

    // Before any child exists, so a broken file costs no boot.
    readServerlessManifest(appPath)

    const forwardPort = await this.webFunction.start()

    const emulator = this.createEmulator({
      controllersPath: appPath,
      prefixUrl: DEFAULT_PREFIX_URL,
      port,
      appName,
      serviceTag: tag,
      onRequestLog,
      forwardPort,
    })

    try {
      const boundPort = await emulator.start()

      this.emulator = emulator
      this.assertAlive()
      this.serving = true

      return boundPort
    } catch (error) {
      await this.close().catch(() => {})

      throw error
    }
  }

  public async close(): Promise<void> {
    this.closed = true
    this.serving = false

    const emulator = this.emulator

    this.emulator = null

    try {
      await emulator?.close()
    } finally {
      // The child is detached and callers swallow a close error, so nothing else would stop it.
      await this.webFunction.close()
    }
  }

  public getRegisteredRoutes(): string[] {
    return this.emulator?.getRegisteredRoutes() ?? []
  }

  /** Loading the Lambdas takes time, and the runner may be closed or the child may die meanwhile. */
  private assertAlive(): void {
    const { tag } = this.options

    if (this.closed) throw new Error(`${tag}: closed during boot`)

    if (this.childExit !== null) {
      throw new Error(`${tag}: the Web Function exited (${this.childExit}) while the Lambdas loaded`)
    }
  }
}
