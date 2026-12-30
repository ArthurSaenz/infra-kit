import * as esbuild from 'esbuild'
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import * as fs from 'node:fs'
import * as net from 'node:net'
import * as path from 'node:path'
import process from 'node:process'

import { buildOptions, eventChildBuildOptions } from '../../../../scripts/build.js'
import type { TempTracker } from '../fixtures'

const CLI_ROOT = path.resolve(import.meta.dirname, '../../../..')

export interface DriverOptions {
  /** The monorepo the session runs in. */
  root: string
  logDir: string
  /** Packages the fake `turbo --dry` reports for every app. */
  closure: string[]
  /** Run as if on a terminal: the runner then files output instead of printing it. */
  tty: boolean
  routes: boolean
  watch: boolean
  /** Extra variables of the session's environment. */
  env: Record<string, string>
}

export type DriverMessage = { type: 'log'; text: string } | { type: 'started' }

const sleep = (ms: number): Promise<void> => {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

/** Poll `probe` until it returns a value other than `undefined`; throw with `what` after `timeoutMs`. */
export const waitFor = async <T>(
  what: () => string,
  probe: () => T | undefined | Promise<T | undefined>,
  timeoutMs = 20_000,
): Promise<T> => {
  const deadline = Date.now() + timeoutMs

  while (Date.now() < deadline) {
    const value = await probe()

    if (value !== undefined) return value
    await sleep(25)
  }

  throw new Error(`timed out waiting for ${what()}`)
}

export const hasLiveProcess = (pid: number): boolean => {
  try {
    process.kill(pid, 0)

    return true
  } catch {
    return false
  }
}

/** Build the process a backend runs in, as `dist` ships it. Returns its path. */
export const buildEventChild = async (outDir: string): Promise<string> => {
  await esbuild.build({ ...eventChildBuildOptions, outdir: outDir })

  return path.join(outDir, 'event-child.js')
}

/** Bundle the driver with the real build options, and the child beside it, once per test file. */
export const bundleSession = async (temp: TempTracker): Promise<string> => {
  const cache = path.join(CLI_ROOT, 'node_modules', '.cache')

  fs.mkdirSync(cache, { recursive: true })

  // Under this package's `node_modules`, so the external dependencies resolve.
  const outDir = temp.register(fs.mkdtempSync(path.join(cache, 'dev-session-')))

  await esbuild.build({
    ...buildOptions,
    entryPoints: { driver: path.join(import.meta.dirname, 'driver.ts') },
    outdir: outDir,
    absWorkingDir: CLI_ROOT,
  })

  await buildEventChild(outDir)

  return outDir
}

export interface SocketCounter {
  port: number
  open: () => number
  close: () => void
}

/** A local TCP server that stands in for a database and counts the sockets that are open to it. */
export const countSockets = async (): Promise<SocketCounter> => {
  const sockets = new Set<net.Socket>()

  const server = net.createServer((socket) => {
    sockets.add(socket)
    socket.resume()
    // A killed process can end its sockets with a reset.
    socket.on('error', () => {})

    socket.on('close', () => {
      sockets.delete(socket)
    })
  })

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve)
  })

  return {
    port: (server.address() as net.AddressInfo).port,
    open: () => {
      return sockets.size
    },
    close: () => {
      for (const socket of sockets) socket.destroy()
      server.close()
    },
  }
}

/** A running session, driven from the test. */
export class Session {
  readonly logs: Array<{ text: string }> = []
  output = ''
  private started = false
  private ended: { code: number | null; signal: NodeJS.Signals | null } | undefined
  private readonly child: ChildProcess

  constructor(
    outDir: string,
    private readonly options: Pick<DriverOptions, 'root' | 'logDir'> & Partial<DriverOptions>,
  ) {
    const driverOptions: DriverOptions = { tty: false, routes: false, watch: true, closure: [], env: {}, ...options }

    this.child = spawn(process.execPath, [path.join(outDir, 'driver.js'), JSON.stringify(driverOptions)], {
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      env: { ...process.env, DEV_SERVER_CHOKIDAR_POLL: '1', ...driverOptions.env },
    })

    for (const stream of [this.child.stdout, this.child.stderr]) {
      stream?.on('data', (chunk) => {
        this.output += String(chunk)
      })
    }

    this.child.on('message', (message) => {
      const received = message as DriverMessage

      if (received.type === 'started') this.started = true
      else this.logs.push({ text: received.text })
    })

    this.child.on('exit', (code, signal) => {
      this.ended = { code, signal }
    })
  }

  get pid(): number {
    return this.child.pid ?? 0
  }

  get running(): boolean {
    return this.ended === undefined
  }

  private describe(): string {
    return this.logs
      .map((line) => {
        return line.text
      })
      .concat(this.output)
      .join('\n')
  }

  /** Wait until the session serves and its watcher sees changes. */
  async ready(): Promise<void> {
    await waitFor(
      () => {
        return `the session to start\n${this.describe()}`
      },
      () => {
        return this.started || this.ended ? true : undefined
      },
    )

    if (!this.started) throw new Error(`the session ended during boot\n${this.describe()}`)

    // chokidar gives no ready signal through the runner: a save before its first poll would go unseen.
    await sleep(1200)
  }

  port(app: string): number {
    const fragment = path.join(this.options.root, '.infra-kit', 'dev-context', `${app}.json`)

    return (JSON.parse(fs.readFileSync(fragment, 'utf8')) as { port: number }).port
  }

  async get<T>(app: string, url: string): Promise<T> {
    return (await (await fetch(`http://127.0.0.1:${this.port(app)}${url}`)).json()) as T
  }

  /** Run `change`, wait for the restart it causes, and return its closing line. */
  async restartAfter(change: () => void): Promise<string> {
    const from = this.logs.length

    change()

    return (await this.waitForLog(/Restarted |Failed to /, from)).text
  }

  waitForLog(pattern: RegExp, from = 0, timeoutMs?: number): Promise<{ text: string }> {
    return waitFor(
      () => {
        return `${String(pattern)}\n${this.describe()}`
      },
      () => {
        return this.logs.slice(from).find((line) => {
          return pattern.test(line.text)
        })
      },
      timeoutMs,
    )
  }

  signal(signal: NodeJS.Signals): void {
    this.child.kill(signal)
  }

  /** End the session as a fault that no barrier catches would. */
  fatal(): void {
    this.child.send('fatal')
  }

  async waitForExit(): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
    return waitFor(
      () => {
        return `the session to exit\n${this.describe()}`
      },
      () => {
        return this.ended
      },
    )
  }

  async stop(): Promise<void> {
    if (this.ended) return

    this.signal('SIGTERM')
    await this.waitForExit()
  }
}
