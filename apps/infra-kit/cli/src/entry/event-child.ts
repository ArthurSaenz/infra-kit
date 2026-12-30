/**
 * One backend's Event Functions in a process of their own, for `infra-kit dev`. Spawned as `node event-child.mjs
 * <start>` and NEVER run by a human, so it carries no hashbang. Its bundle holds every dependency: the runner runs
 * a copy of the file from outside this package (see `src/dev/event-child-file.ts`).
 */
import process from 'node:process'
import { inspect } from 'node:util'

import { formatFault, registerCrashBarrier } from 'src/dev/crash-barrier'
import { eventStartSchema, writeReply } from 'src/dev/event-protocol'
import { installOutputIntercept } from 'src/dev/output-intercept'
import { watchParent } from 'src/dev/parent-watch'
import { ServerlessLocalRun } from 'src/dev/serverless-local-run'

const start = eventStartSchema.parse(JSON.parse(process.argv[2] ?? 'null'))

// First of all: the runner can be gone already.
watchParent(start.runnerPid)

// Bound before any handler module loads, which may replace it.
const exit = process.exit.bind(process)

// Without a listener, one line printed into a closed pipe would be an uncaught EPIPE.
for (const stream of [process.stdout, process.stderr]) stream.on('error', () => {})

let listening = false

const fail = (error: unknown): void => {
  const described =
    error instanceof Error
      ? { name: String(error.name), message: String(error.message) }
      : { name: 'Error', message: inspect(error) }

  writeReply({ type: 'failed', error: described })
  exit(1)
}

registerCrashBarrier({
  onFault: (event, error) => {
    if (listening) writeReply({ type: 'fault', detail: formatFault(event, error) })
    else fail(error)
  },
})

if (start.capturesOutput) {
  const intercept = installOutputIntercept({
    service: start.tag,
    sink: {
      write: (_service, text, meta) => {
        writeReply({ type: 'log', level: meta?.level ?? 'info', text })
      },
    },
  })

  // Files what was printed without a line end. It is often the last word of a process that ends itself.
  process.on('exit', intercept.uninstall)
}

const server = new ServerlessLocalRun({
  controllersPath: start.controllersPath,
  prefixUrl: start.prefixUrl,
  port: start.port,
  appName: start.appName,
  forwardPort: start.forwardPort,
  onRequestLog: (request) => {
    writeReply({ type: 'request', ...request })
  },
})

server.start().then((port) => {
  listening = true
  writeReply({ type: 'listening', port, routes: server.getRegisteredRoutes() })
}, fail)
