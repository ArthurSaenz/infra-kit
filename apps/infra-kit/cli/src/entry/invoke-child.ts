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

import { INVOKE_SOURCE, invokeRequestSchema } from 'src/dev/invoke-protocol'
import type { InvokeReply, InvokeRequest } from 'src/dev/invoke-protocol'
import { createLambdaContext } from 'src/dev/lambda-context'

// Bound before the handler module loads, which may replace `process.send` or `process.exit`.
const send = process.send?.bind(process)
const exit = process.exit.bind(process)

/** Exit once what the handler printed is written: a pipe's buffered tail is lost on `process.exit`. */
const flushAndExit = (): void => {
  process.stdout.write('', () => {
    process.stderr.write('', () => {
      exit(0)
    })
  })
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

    const context = createLambdaContext({ functionName: request.functionName, timeoutMs: request.timeoutMs })
    const result: unknown = await handler(request.event, context)

    return { source: INVOKE_SOURCE, type: 'returned', json: JSON.stringify(result) ?? 'null' }
  } catch (error) {
    console.error(error)

    const { name, message } = error instanceof Error ? error : { name: 'Error', message: String(error) }

    return { source: INVOKE_SOURCE, type: 'failed', error: { name, message } }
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
