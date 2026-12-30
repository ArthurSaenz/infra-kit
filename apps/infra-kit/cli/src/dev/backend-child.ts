/** What the two runners that own a backend process share: its output, its exit and its boot limits. */
import type { ChildProcess, SpawnOptions } from 'node:child_process'
import type { Readable } from 'node:stream'

import type { ManagedChild, UnexpectedExitHandler } from './managed-child.js'

/** How long a backend may take to listen. Its boot can read SSM and open a database, so it is generous. */
export const BOOT_TIMEOUT_MS = 60_000

/** A dead child's last output can arrive after `exit`; wait this long for its pipes to close. */
const OUTPUT_DRAIN_MS = 250

/** Lines kept for a boot-failure message. */
const TAIL_LINES = 20

export type SpawnBackend = (command: string, args: string[], options: SpawnOptions) => ChildProcess

export type SuperviseBackend = (
  child: ChildProcess,
  graceMs?: number,
  onUnexpectedExit?: UnexpectedExitHandler,
) => ManagedChild

export const delay = (ms: number): Promise<void> => {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

/** The last lines a backend printed, for the message of a boot that fails. */
export class OutputTail {
  private readonly lines: string[] = []

  push(line: string): void {
    this.lines.push(line)
    if (this.lines.length > TAIL_LINES) this.lines.shift()
  }

  includes(text: string): boolean {
    return this.lines.some((line) => {
      return line.includes(text)
    })
  }

  /** The lines as a suffix for a message; empty when nothing was printed. */
  toString(): string {
    return this.lines.length > 0 ? `\n${this.lines.join('\n')}` : ''
  }
}

export interface ChildExit {
  /** How the child ended, or `null` while it runs. */
  detail: () => string | null
  /** Settles when the child has exited. A dead group can still hold a zombie until this fires. */
  exited: Promise<void>
  /** Settles when the child's last output has arrived, or after a short limit. */
  drained: () => Promise<void>
}

export const trackExit = (child: ChildProcess): ChildExit => {
  let detail: string | null = null

  const exited = new Promise<void>((resolve) => {
    child.once('exit', (code, signal) => {
      detail = signal == null ? `code ${code ?? 'null'}` : `signal ${signal}`
      resolve()
    })

    // A spawn that fails emits `error` and may never emit `exit`.
    child.once('error', () => {
      resolve()
    })
  })

  const closed = new Promise<void>((resolve) => {
    child.once('close', () => {
      resolve()
    })
  })

  return {
    detail: () => {
      return detail
    },
    exited,
    drained: () => {
      return Promise.race([closed, delay(OUTPUT_DRAIN_MS)])
    },
  }
}

/** Call `onLine` with every whole line of `stream`. A pipe chunk ends wherever the read did. */
export const pipeLines = (stream: Readable | null, onLine: (line: string) => void): void => {
  if (stream == null) return

  let pending = ''

  stream.setEncoding('utf-8')

  stream.on('data', (chunk: string) => {
    const lines = (pending + chunk).split('\n')

    pending = lines.pop() ?? ''
    for (const line of lines) onLine(line)
  })

  stream.on('end', () => {
    if (pending !== '') onLine(pending)
    pending = ''
  })
}
