import { WEB_FUNCTION_DIST_ENTRY } from '@slip-stream-kit/config/package-type'
import { spawn as nodeSpawn } from 'node:child_process'
import type { ChildProcess, SpawnOptions } from 'node:child_process'
import * as fs from 'node:fs'
import * as net from 'node:net'
import * as path from 'node:path'
import process from 'node:process'
import type { Readable } from 'node:stream'

import type { DevLogSink } from './log-sink.js'
import { superviseChild } from './managed-child.js'
import type { ManagedChild, UnexpectedExitHandler } from './managed-child.js'
import { defaultIsListening } from './proxy/portless-driver.js'
import type { LogLevel } from './render.js'
import type { BackendRunner } from './runner-types.js'

/** How long a Web Function may take to accept TCP. Its boot reads SSM and opens a DB, so it is generous. */
export const BOOT_TIMEOUT_MS = 60_000

const LISTEN_POLL_MS = 100

/** A dead child's last output can arrive after `exit`; wait this long for its pipes to close. */
const OUTPUT_DRAIN_MS = 250

/** Lines kept for a boot-failure message. */
const TAIL_LINES = 20

/** Powertools Logger levels that mean an error. */
const ERROR_LEVELS = new Set(['ERROR', 'CRITICAL', 'FATAL'])

export type SpawnWebFunction = (command: string, args: string[], options: SpawnOptions) => ChildProcess

export type SuperviseWebFunction = (
  child: ChildProcess,
  graceMs?: number,
  onUnexpectedExit?: UnexpectedExitHandler,
) => ManagedChild

export interface WebFunctionRunOptions {
  /** Absolute path of the backend package. */
  appPath: string
  /** The service tag (`<app>/api`) the child's output is filed under. */
  tag: string
  /** Explicitly configured port (`{APP}_PORT` or `PORT`), or `undefined` for a free port. */
  port: number | undefined
  sink: Pick<DevLogSink, 'write'>
  /** Fires when the child dies after it served, without `close()`. */
  onUnexpectedExit?: (detail: string) => void
}

/** Injectable seams. Every one defaults to the real world. */
export interface WebFunctionRunDeps {
  spawn?: SpawnWebFunction
  pickFreePort?: () => Promise<number>
  supervise?: SuperviseWebFunction
  hasListener?: (port: number) => Promise<boolean>
  bootTimeoutMs?: number
}

class WebFunctionBootError extends Error {
  constructor(
    message: string,
    readonly addressInUse: boolean,
  ) {
    super(message)
  }
}

/** Bind `127.0.0.1:0`, read the port the OS chose, and release it. */
export const pickFreePort = (): Promise<number> => {
  return new Promise((resolve, reject) => {
    const server = net.createServer()

    server.unref()
    server.once('error', reject)

    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address != null ? address.port : 0

      server.close(() => {
        resolve(port)
      })
    })
  })
}

/**
 * The level of one stdout line. Powertools Logger writes JSON with a `level` field to stdout, errors
 * included, so the level is read from that declared field and never guessed from free text.
 */
export const stdoutLineLevel = (line: string): LogLevel => {
  let parsed: unknown

  try {
    parsed = JSON.parse(line)
  } catch {
    return 'info'
  }

  const level = typeof parsed === 'object' && parsed !== null ? (parsed as { level?: unknown }).level : undefined

  if (typeof level !== 'string') return 'info'

  const upper = level.toUpperCase()

  if (ERROR_LEVELS.has(upper)) return 'error'

  return upper === 'WARN' ? 'warn' : 'info'
}

const delay = (ms: number): Promise<void> => {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

/**
 * Runs a package's AWS Lambda Web Function — a long-running HTTP server — as a supervised child process.
 * A restart replaces the whole process, so new code is always loaded.
 */
// The node binary is spawned directly (no `pnpm exec`, no shell) and detached: `superviseChild` then
// signals the child's whole process group, so the server's own children die with it, and the force-reap
// registry reaches it on a second Ctrl-C.
export class WebFunctionRun implements BackendRunner {
  public readonly reloadsInPlace = false
  public readonly ownsChild = true

  private readonly spawn: SpawnWebFunction
  private readonly pickFreePort: () => Promise<number>
  private readonly supervise: SuperviseWebFunction
  private readonly hasListener: (port: number) => Promise<boolean>
  private readonly bootTimeoutMs: number
  private handle: ManagedChild | null = null
  /** True between a successful `start()` and `close()`: only then is a child exit a crash to report. */
  private serving = false
  /**
   * Set by `close()` and never cleared: dev builds a new runner for every start and restart, so a closed
   * runner is done. A boot that sees it stops at its next step and kills what it spawned.
   */
  private closed = false
  private booting: Promise<number> | null = null
  /** Settles when the current child has exited. A dead group can still hold a zombie until this fires. */
  private exited: Promise<void> = Promise.resolve()

  constructor(
    private readonly options: WebFunctionRunOptions,
    deps: WebFunctionRunDeps = {},
  ) {
    this.spawn = deps.spawn ?? nodeSpawn
    this.pickFreePort = deps.pickFreePort ?? pickFreePort
    this.supervise = deps.supervise ?? superviseChild
    this.hasListener = deps.hasListener ?? defaultIsListening
    this.bootTimeoutMs = deps.bootTimeoutMs ?? BOOT_TIMEOUT_MS
  }

  /** Absolute path of the compiled server entry. */
  private get entry(): string {
    return path.join(this.options.appPath, ...WEB_FUNCTION_DIST_ENTRY.split('/'))
  }

  public start(): Promise<number> {
    const booting = this.startOnce()

    this.booting = booting

    return booting
  }

  public async close(): Promise<void> {
    this.closed = true
    this.serving = false
    // A boot in flight owns the child it spawned and kills it on its next step; wait for that, so a
    // Ctrl-C during boot cannot return while the child still runs.
    await this.booting?.catch(() => {})

    const handle = this.handle

    this.handle = null
    await handle?.kill()
    // `kill()` returns once the group is gone, which on macOS can be before node has reaped the child.
    await this.exited
  }

  public getRegisteredRoutes(): string[] {
    return []
  }

  private async startOnce(): Promise<number> {
    if (!fs.existsSync(this.entry)) {
      throw new Error(`${this.options.tag}: run the package build; expected \`${WEB_FUNCTION_DIST_ENTRY}\``)
    }

    const explicit = this.options.port

    try {
      return await this.boot(explicit ?? (await this.freePort()))
    } catch (error) {
      // A free port can be taken between our probe bind and the child's bind. An explicit port is the
      // user's choice, so it is never silently replaced.
      if (this.closed || explicit !== undefined || !(error instanceof WebFunctionBootError) || !error.addressInUse) {
        throw error
      }

      return this.boot(await this.freePort())
    }
  }

  private async freePort(): Promise<number> {
    const port = await this.pickFreePort()

    this.assertOpen()

    return port
  }

  private assertOpen(): void {
    if (this.closed) throw new WebFunctionBootError(`${this.options.tag}: closed during boot`, false)
  }

  private async boot(port: number): Promise<number> {
    if (await this.hasListener(port)) {
      throw new WebFunctionBootError(`${this.options.tag}: port ${port} is already in use (EADDRINUSE)`, true)
    }

    this.assertOpen()

    const tail: string[] = []
    const { child, state, outputClosed } = this.spawnChild(port, tail)

    const handle = this.supervise(child, undefined, (detail) => {
      if (this.serving) this.options.onUnexpectedExit?.(detail)
    })

    this.handle = handle

    const hasExited = (): boolean => {
      return state.exit !== null
    }

    const listening = !this.closed && (await this.waitForListen(port, hasExited))

    if (listening && !this.closed) {
      this.serving = true

      return port
    }

    // Read before the kill below: the exit that kill causes is ours, not the boot failure.
    const exit = state.exit

    if (exit !== null) await Promise.race([outputClosed, delay(OUTPUT_DRAIN_MS)])

    this.handle = null
    await handle.kill()
    await this.exited
    this.assertOpen()

    throw this.bootFailure(port, exit, tail)
  }

  /** Spawn the server on `port`, piping its output to the sink and `tail`. */
  private spawnChild(
    port: number,
    tail: string[],
  ): { child: ChildProcess; state: { exit: string | null }; outputClosed: Promise<void> } {
    const child = this.spawn(process.execPath, [this.entry], {
      cwd: this.options.appPath,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, AWS_LAMBDA_HTTP_ENDPOINT: `127.0.0.1:${port}` },
    })

    const state: { exit: string | null } = { exit: null }

    this.exited = new Promise<void>((resolve) => {
      child.once('exit', (code, signal) => {
        state.exit = signal == null ? `code ${code ?? 'null'}` : `signal ${signal}`
        resolve()
      })

      // A spawn that fails emits `error` and may never emit `exit`.
      child.once('error', () => {
        resolve()
      })
    })

    const outputClosed = new Promise<void>((resolve) => {
      child.once('close', () => {
        resolve()
      })
    })

    this.pipeLines(child.stdout, tail, stdoutLineLevel)

    this.pipeLines(child.stderr, tail, () => {
      return 'error'
    })

    return { child, state, outputClosed }
  }

  private bootFailure(port: number, exit: string | null, tail: string[]): WebFunctionBootError {
    const output = tail.length > 0 ? `\n${tail.join('\n')}` : ''

    if (exit === null) {
      return new WebFunctionBootError(
        `${this.options.tag}: did not accept TCP on :${port} within ${this.bootTimeoutMs}ms${output}`,
        false,
      )
    }

    return new WebFunctionBootError(
      `${this.options.tag}: exited (${exit}) before it listened on :${port}${output}`,
      tail.some((line) => {
        return line.includes('EADDRINUSE')
      }),
    )
  }

  /** True once the port accepts TCP while the child is alive; false on exit or timeout. */
  private async waitForListen(port: number, hasExited: () => boolean): Promise<boolean> {
    const deadline = Date.now() + this.bootTimeoutMs

    while (!hasExited() && !this.closed && Date.now() < deadline) {
      if (await this.hasListener(port)) return !hasExited()
      await delay(LISTEN_POLL_MS)
    }

    return false
  }

  /** Forward whole lines to the sink and the boot tail. A pipe chunk ends wherever the read did. */
  private pipeLines(stream: Readable | null, tail: string[], levelOf: (line: string) => LogLevel): void {
    if (stream == null) return

    let pending = ''

    const emit = (line: string): void => {
      tail.push(line)
      if (tail.length > TAIL_LINES) tail.shift()
      this.options.sink.write(this.options.tag, line, { level: levelOf(line) })
    }

    stream.setEncoding('utf-8')

    stream.on('data', (chunk: string) => {
      const lines = (pending + chunk).split('\n')

      pending = lines.pop() ?? ''
      for (const line of lines) emit(line)
    })

    stream.on('end', () => {
      if (pending !== '') emit(pending)
      pending = ''
    })
  }
}
