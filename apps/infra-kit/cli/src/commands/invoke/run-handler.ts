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
  /** Set when a signal ended the child before a result. */
  signalExitCode: number | null
  exceededTimeout: boolean
  durationMs: number
}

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

  const onSpawn = (child: ChildProcess): void => {
    child.on('message', onReply)

    child.once('exit', (_code, exitSignal) => {
      signal = exitSignal
    })

    // A child that is already dead is reported by its exit, not by this write.
    child.send(request, () => {})
  }

  let exitCode: number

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
