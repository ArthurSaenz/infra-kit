import { EventRun } from './event-run.js'
import type { EventRunOptions } from './event-run.js'
import { DEFAULT_PREFIX_URL } from './ports.js'
import type { BackendRunner } from './runner-types.js'
import { readServerlessManifest } from './serverless-manifest.js'
import { WebFunctionRun } from './web-function-run.js'
import type { WebFunctionRunOptions } from './web-function-run.js'

export type MixedRunOptions = Omit<EventRunOptions, 'prefixUrl' | 'forwardPort'>

/** Injectable seams. Both default to the real runners. */
export interface MixedRunDeps {
  createEmulator?: (options: EventRunOptions) => BackendRunner
  createWebFunction?: (options: WebFunctionRunOptions) => BackendRunner
}

/**
 * Runs a package that has both `http` Lambdas and a Web Function behind one address, each in a child process. The
 * Lambda emulator owns the port and forwards every request its `serverless.yml` routes do not own to the Web
 * Function.
 */
export class MixedRun implements BackendRunner {
  public readonly routeOwner = 'both'

  private readonly webFunction: BackendRunner
  private readonly createEmulator: (options: EventRunOptions) => BackendRunner
  private emulator: BackendRunner | null = null
  /** Rejects when `close()` runs or the Web Function dies. Loading the Lambdas can take long, so `start()` races it. */
  private readonly aborted: Promise<never>
  private abort: (reason: Error) => void = () => {}
  private serving = false

  constructor(
    private readonly options: MixedRunOptions,
    deps: MixedRunDeps = {},
  ) {
    const { appPath, tag, sink } = options

    this.aborted = new Promise<never>((_resolve, reject) => {
      this.abort = reject
    })

    // Nobody waits for it once `start()` has settled.
    this.aborted.catch(() => {})

    this.createEmulator =
      deps.createEmulator ??
      ((emulatorOptions) => {
        return new EventRun(emulatorOptions)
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
        if (this.serving) options.onUnexpectedExit(detail)
        else this.abort(new Error(`${tag}: the Web Function exited (${detail}) while the Lambdas loaded`))
      },
    })
  }

  public async start(): Promise<number> {
    const { appPath } = this.options

    // Before any child exists, so a broken file costs no boot.
    readServerlessManifest(appPath)

    const forwardPort = await this.webFunction.start()

    const emulator = this.createEmulator({ ...this.options, prefixUrl: DEFAULT_PREFIX_URL, forwardPort })

    this.emulator = emulator

    try {
      // `aborted` first: when both have settled, the runner must not serve.
      const boundPort = await Promise.race([this.aborted, emulator.start()])

      this.serving = true

      return boundPort
    } catch (error) {
      await this.close().catch(() => {})

      throw error
    }
  }

  public async close(): Promise<void> {
    this.serving = false
    this.abort(new Error(`${this.options.tag}: closed during boot`))

    const emulator = this.emulator

    this.emulator = null

    try {
      await emulator?.close()
    } finally {
      // Both children are detached and callers swallow a close error, so nothing else would stop this one.
      await this.webFunction.close()
    }
  }

  public getRegisteredRoutes(): string[] {
    return this.emulator?.getRegisteredRoutes() ?? []
  }
}
