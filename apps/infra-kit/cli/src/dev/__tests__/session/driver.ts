/**
 * One real `infra-kit dev` session for the integration tests, without turbo, portless or a terminal UI. It wires
 * the crash barrier and the signals as `entry/dev-server.ts` does. {@link file://./harness.ts} bundles it, runs
 * it in a plain `node` and reads its messages: vitest replaces `import()`, so a handler never loads there the
 * way it does in a session.
 */
import process from 'node:process'

import { formatFault, registerCrashBarrier } from 'src/dev/crash-barrier'
import { DevServerRunner } from 'src/dev/dev-server'
import type { DevUi } from 'src/dev/dev-ui'
import { createDevLogSink } from 'src/dev/log-sink'
import { registerSignalShutdown } from 'src/dev/signal-shutdown'
import type { PortlessDriver } from 'src/integrations/portless'

import type { DriverMessage, DriverOptions } from './harness'

const options = JSON.parse(process.argv[2] ?? '{}') as DriverOptions

const send = (message: DriverMessage): void => {
  process.send?.(message)
}

const noop = (): void => {}

const ui: DevUi = {
  narrate: noop,
  log: (text) => {
    send({ type: 'log', text })
  },
  logFn: noop,
  bootStep: noop,
  ready: noop,
  refresh: noop,
  dispose: noop,
}

const proxy: PortlessDriver = {
  binPath: () => {
    return '/portless'
  },
  hasAvailability: () => {
    return Promise.resolve(true)
  },
  hasServingProxy: () => {
    return Promise.resolve(true)
  },
  probeProxy: () => {
    return Promise.resolve('serving')
  },
  hasInstalledService: () => {
    return 'yes'
  },
  registerAlias: () => {
    return Promise.resolve(true)
  },
  removeAlias: () => {
    return Promise.resolve()
  },
}

process.chdir(options.root)

const runner = new DevServerRunner(
  { watch: options.watch, tty: options.tty, routes: options.routes },
  () => {
    return Promise.resolve()
  },
  () => {
    return {
      kill: () => {
        return Promise.resolve()
      },
    }
  },
  undefined,
  () => {
    return Promise.resolve(options.closure)
  },
  ui,
  undefined,
  proxy,
  createDevLogSink({ dir: options.logDir }),
)

process.on('message', (message) => {
  if (message !== 'fatal') return

  // What a fault outside the barrier does to a session: Node ends the process and runs no teardown.
  process.exit(1)
})

const boot = async (): Promise<void> => {
  await runner.start()

  registerCrashBarrier({
    onFault: (event, error) => {
      runner.reportFault(formatFault(event, error))
    },
  })

  registerSignalShutdown({
    onSignal: () => {
      return runner.shutdown()
    },
  })

  send({ type: 'started' })
}

boot().catch((error: unknown) => {
  send({ type: 'log', text: `boot failed: ${String(error)}` })
  process.exit(1)
})
