import type { ChildProcess } from 'node:child_process'
import os from 'node:os'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

import { invokeReplySchema } from 'src/dev/invoke-protocol'
import type { InvokeReply, InvokeRequest } from 'src/dev/invoke-protocol'
import { spawnForwardingSignals } from 'src/lib/spawn-forwarding-signals'

export interface HandlerRun {
  /** The handler's return value; `null` when it did not return. */
  result: unknown
  error: { name: string; message: string } | null
  /** Set when a signal to this process or to the child ended the run before a result. */
  signalExitCode: number | null
  exceededTimeout: boolean
  durationMs: number
}

const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const

/** `pnpm exec` relays a Ctrl-C this process also gets from the terminal, so one key press arrives twice. */
const REPEAT_WINDOW_MS = 500

type Outcome = Exclude<InvokeReply, { type: 'invoking' }>

/** `dist/invoke-child.js`, emitted beside this bundle. */
const childPath = (): string => {
  return fileURLToPath(new URL('./invoke-child.js', import.meta.url))
}

/**
 * Run one handler in a child process and wait for the child to exit. The timeout only calls `onTimeout`: AWS
 * would stop the function there, but a kill on a slow machine can leave real data half changed.
 */
export const runHandler = async (
  request: InvokeRequest,
  options: { cwd: string; onTimeout: () => void },
): Promise<HandlerRun> => {
  const startedAt = Date.now()
  let outcome: Outcome | undefined
  let signal: NodeJS.Signals | null = null
  let child: ChildProcess | undefined
  let interruptedAt: number | undefined
  let timer: NodeJS.Timeout | undefined
  let exceededTimeout = false

  const onReply = (message: unknown): void => {
    const reply = invokeReplySchema.safeParse(message)

    if (!reply.success || outcome !== undefined) return

    if (reply.data.type !== 'invoking') {
      outcome = reply.data
      clearTimeout(timer)

      return
    }

    timer ??= setTimeout(() => {
      exceededTimeout = true
      options.onTimeout()
    }, request.timeoutMs)
  }

  // Holds this process until the child is gone, so the result document is written. A terminal's Ctrl-C already
  // reached the child; a handler that ignores it is stopped by the second one.
  const onSignal = (received: NodeJS.Signals): void => {
    signal ??= received

    if (received !== 'SIGINT') return

    interruptedAt ??= Date.now()

    if (Date.now() - interruptedAt > REPEAT_WINDOW_MS) child?.kill('SIGKILL')
  }

  const onSpawn = (spawned: ChildProcess): void => {
    child = spawned
    child.on('message', onReply)

    child.once('exit', (_code, exitSignal) => {
      signal ??= exitSignal
    })

    // A child that is already dead is reported by its exit, not by this write.
    child.send(request, () => {})
  }

  let exitCode: number

  for (const name of SIGNALS) process.on(name, onSignal)

  try {
    exitCode = await spawnForwardingSignals(
      process.execPath,
      [childPath()],
      { cwd: options.cwd, env: process.env, stdio: ['ignore', 2, 2, 'ipc'] },
      onSpawn,
    )
  } finally {
    // An open timer would hold the CLI and print a false warning.
    clearTimeout(timer)
    for (const name of SIGNALS) process.off(name, onSignal)
  }

  const run = { result: null, signalExitCode: null, exceededTimeout, durationMs: Date.now() - startedAt }

  if (outcome?.type === 'returned') return { ...run, result: JSON.parse(outcome.json), error: null }
  if (outcome?.type === 'failed') return { ...run, error: outcome.error }

  if (signal !== null) {
    return {
      ...run,
      error: { name: 'Interrupted', message: `${signal} ended the handler before it returned` },
      signalExitCode: 128 + os.constants.signals[signal as NodeJS.Signals],
    }
  }

  return {
    ...run,
    error: { name: 'NoResult', message: `the process exited with code ${exitCode} before the handler returned` },
  }
}
