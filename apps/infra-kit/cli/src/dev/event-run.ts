import { spawn as nodeSpawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import process from 'node:process'
import type { Readable } from 'node:stream'

import { BOOT_TIMEOUT_MS, OutputTail, pipeLines, trackExit } from './backend-child.js'
import type { ChildExit, SpawnBackend } from './backend-child.js'
import { REPLY_FD, parseReply } from './event-protocol.js'
import type { EventReply, EventStart } from './event-protocol.js'
import type { DevLogSink } from './log-sink.js'
import { superviseChild } from './managed-child.js'
import type { ManagedChild } from './managed-child.js'
import type { BackendRunner } from './runner-types.js'
import type { IServerConfig } from './serverless-local-run.js'

export interface EventRunOptions {
  /** Absolute path of the backend package. */
  appPath: string
  appName: string
  /** The service tag (`<app>/api`) the child's output is filed under. */
  tag: string
  prefixUrl: string
  /** Explicitly configured port, tried first; the child falls back to a free one. */
  port: number | undefined
  /** Loopback port of the package's Web Function; see {@link IServerConfig.forwardPort}. */
  forwardPort?: number
  /** Path of the child's bundle, `event-child.js`. */
  childPath: string
  /** File what the app prints into `sink`. Off → the child prints to this process's own stdout and stderr. */
  capturesOutput: boolean
  sink: Pick<DevLogSink, 'write'>
  onRequestLog: NonNullable<IServerConfig['onRequestLog']>
  /** An error escaped a handler's async path. The app keeps serving. */
  onFault: (detail: string) => void
  /** The child died after it served, without `close()`. */
  onUnexpectedExit: (detail: string) => void
}

/** Injectable seams. Every one defaults to the real world. */
export interface EventRunDeps {
  spawn?: SpawnBackend
  bootTimeoutMs?: number
}

/**
 * Runs a package's Event Functions — the whole Lambda emulator and the handlers — as a supervised child process.
 * A restart replaces the process, so new code is always loaded and the operating system frees every socket,
 * timer and pool of the old one, whatever library opened it.
 */
export class EventRun implements BackendRunner {
  public readonly routeOwner = 'runner'

  private readonly spawn: SpawnBackend
  private readonly bootTimeoutMs: number
  private handle: ManagedChild | null = null
  private exit: ChildExit | null = null
  private routes: string[] = []
  /** True between a successful `start()` and `close()`: only then is a child exit a crash to report. */
  private serving = false
  /** Set by `close()` and never cleared: every start and restart builds a new runner. */
  private closed = false
  private abortBoot: (reason: Error) => void = () => {}

  constructor(
    private readonly options: EventRunOptions,
    deps: EventRunDeps = {},
  ) {
    this.spawn = deps.spawn ?? nodeSpawn
    this.bootTimeoutMs = deps.bootTimeoutMs ?? BOOT_TIMEOUT_MS
  }

  public async start(): Promise<number> {
    if (this.closed) throw new Error(`${this.options.tag}: closed during boot`)

    const { tag, childPath, capturesOutput, sink } = this.options
    const tail = new OutputTail()

    const child = this.spawn(process.execPath, [childPath, JSON.stringify(this.startArgument())], {
      // Where handlers have always run: code that reads a file by a relative path depends on it.
      cwd: process.cwd(),
      // A group of its own, so the kill reaches whatever the app spawned.
      detached: true,
      stdio: ['ignore', ...(capturesOutput ? (['pipe', 'pipe'] as const) : (['inherit', 'inherit'] as const)), 'pipe'],
      env: { ...process.env },
    })

    const exit = trackExit(child)

    this.exit = exit

    // No grace: nothing in the child is worth waiting for, and a restart waits for this kill.
    this.handle = superviseChild(child, 0, (detail) => {
      if (this.serving) this.options.onUnexpectedExit(detail)
    })

    // What the child prints past the capture in its own process: native code, and a fatal report of Node.
    for (const [stream, level] of [
      [child.stdout, 'info'],
      [child.stderr, 'warn'],
    ] as const) {
      pipeLines(stream, (line) => {
        tail.push(line)
        sink.write(tag, line, { level })
      })
    }

    try {
      const { port, routes } = await this.waitForBoot(child, exit, tail)

      this.routes = routes
      this.serving = true
      sink.write(tag, `process ${child.pid} serves on port ${port}`, { level: 'info' })

      return port
    } catch (error) {
      await this.close()

      throw error
    }
  }

  public async close(): Promise<void> {
    this.closed = true
    this.serving = false
    this.abortBoot(new Error(`${this.options.tag}: closed during boot`))

    await this.handle?.kill()
    // `kill()` returns once the group is gone, which on macOS can be before node has reaped the child.
    await this.exit?.exited
  }

  public getRegisteredRoutes(): string[] {
    return this.routes
  }

  private async waitForBoot(
    child: ChildProcess,
    exit: ChildExit,
    tail: OutputTail,
  ): Promise<Extract<EventReply, { type: 'listening' }>> {
    const { tag } = this.options
    let timer: NodeJS.Timeout | undefined

    const boot = new Promise<Extract<EventReply, { type: 'listening' }>>((resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`${tag}: did not listen within ${this.bootTimeoutMs}ms${String(tail)}`))
      }, this.bootTimeoutMs)

      this.abortBoot = reject

      pipeLines((child.stdio[REPLY_FD] ?? null) as Readable | null, (line) => {
        const reply = parseReply(line)

        if (reply === undefined) return

        if (reply.type === 'listening') {
          resolve(reply)
        } else if (reply.type === 'failed') {
          reject(Object.assign(new Error(reply.error.message), { name: reply.error.name }))
        } else {
          this.report(reply, tail)
        }
      })

      child.once('error', (error) => {
        reject(new Error(`${tag}: failed to spawn: ${error.message}`))
      })

      child.once('exit', () => {
        // Its last messages, `failed` among them, can still be on their way.
        void exit.drained().then(() => {
          reject(new Error(`${tag}: exited (${exit.detail() ?? 'unknown'}) before it listened${String(tail)}`))
        })
      })
    })

    return boot.finally(() => {
      clearTimeout(timer)
    })
  }

  private startArgument(): EventStart {
    const { tag, appPath, appName, prefixUrl, port, forwardPort, capturesOutput } = this.options

    return {
      runnerPid: process.pid,
      capturesOutput,
      tag,
      controllersPath: appPath,
      prefixUrl,
      appName,
      port,
      forwardPort,
    }
  }

  private report(reply: Extract<EventReply, { type: 'request' | 'log' | 'fault' }>, tail: OutputTail): void {
    if (reply.type === 'request') {
      const { method, path, status, ms } = reply

      this.options.onRequestLog({ method, path, status, ms })
    } else if (reply.type === 'fault') {
      this.options.onFault(reply.detail)
    } else {
      tail.push(reply.text)
      this.options.sink.write(this.options.tag, reply.text, { level: reply.level })
    }
  }
}
