/**
 * Runs one Lambda handler once, for `ik invoke`. Spawned as `node dist/invoke-child.js` with an IPC channel and
 * NEVER run by a human, so it carries no hashbang. A dedicated bundle for the reason `update-check.ts` gives:
 * booting `cli.js` here would run the whole CLI's top-level side effects.
 *
 * stdout and stderr are both the parent's stderr: the result travels over IPC only, so nothing a handler
 * prints can reach the parent's JSON document.
 */
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { inspect } from 'node:util'

import { INVOKE_SOURCE, invokeRequestSchema } from 'src/dev/invoke-protocol'
import type { InvokeReply, InvokeRequest } from 'src/dev/invoke-protocol'
import { createLambdaContext } from 'src/dev/lambda-context'

// Bound before the handler module loads, which may replace any of them; a log interceptor does.
const send = process.send?.bind(process)
const exit = process.exit.bind(process)
const writeStdout = process.stdout.write.bind(process.stdout)
const writeStderr = process.stderr.write.bind(process.stderr)

// `ik invoke … 2>&1 | head` closes the pipe while the handler works. Without a listener its next log line would
// kill it with EPIPE and leave the work half done.
for (const stream of [process.stdout, process.stderr]) stream.on('error', () => {})

const FLUSH_TIMEOUT_MS = 1000

/** Exit once what the handler printed is written: a pipe's buffered tail is lost on `process.exit`. */
const flushAndExit = (): void => {
  // A reader that stopped reading must not hold a run whose result is already sent.
  setTimeout(exit, FLUSH_TIMEOUT_MS, 0)

  writeStdout('', () => {
    writeStderr('', () => {
      exit(0)
    })
  })
}

const refuseCallback = (): never => {
  throw new Error('infra-kit invoke supports only handlers that return a promise or a value, as Node.js 24 Lambdas do')
}

const describeError = (error: unknown): { name: string; message: string } => {
  // `name` and `message` can hold anything, and a reply that fails its schema would hide the real error.
  return error instanceof Error
    ? { name: String(error.name), message: String(error.message) }
    : { name: 'Error', message: inspect(error) }
}

const run = async (request: InvokeRequest): Promise<InvokeReply> => {
  try {
    const module = (await import(pathToFileURL(request.modulePath).href)) as Record<string, unknown>
    const handler = module[request.exportName]

    if (typeof handler !== 'function') {
      const names = Object.keys(module).join(', ') || 'none'

      throw new TypeError(`${request.modulePath} has no function "${request.exportName}"; its exports: ${names}`)
    }

    send?.({ source: INVOKE_SOURCE, type: 'invoking' } satisfies InvokeReply)

    const context = {
      ...createLambdaContext({ functionName: request.functionName, timeoutMs: request.timeoutMs }),
      done: refuseCallback,
      fail: refuseCallback,
      succeed: refuseCallback,
    }

    const returned: unknown = handler(request.event, context, refuseCallback)
    const result: unknown = await returned

    // It returned before its work was done, and this process is about to exit.
    if (handler.length > 2 && returned === undefined) refuseCallback()

    return { source: INVOKE_SOURCE, type: 'returned', json: JSON.stringify(result) ?? 'null' }
  } catch (error) {
    console.error(error)

    return { source: INVOKE_SOURCE, type: 'failed', error: describeError(error) }
  }
}

// The CLI is gone: nobody reads the result, and Ctrl-C can no longer reach this process through it.
process.once('disconnect', () => {
  exit(1)
})

const onMessage = (message: unknown): void => {
  const request = invokeRequestSchema.safeParse(message)

  if (!request.success) return

  process.off('message', onMessage)

  void run(request.data).then((reply) => {
    // A pool the handler left open would keep this process alive, so it exits itself.
    send?.(reply, flushAndExit)
  })
}

process.on('message', onMessage)
