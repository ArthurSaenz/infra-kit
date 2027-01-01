/**
 * The machine daemon: a small process launchd keeps running for the logged-in user. Started as
 * `node daemon.mjs --port=<port>` from `~/.infra-kit/daemon/`, where `setup` puts a copy of this bundle, and
 * NEVER run by a human, so it carries no hashbang. Its identity and its log are the files beside it.
 *
 * `--self-check` is how `setup` tries a bundle before it replaces the running one: serve on a free port, ask
 * it for its own health over mutual TLS, and exit.
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

import { DAEMON_PORT, PORT_TAKEN_EXIT_CODE, daemonFiles } from 'src/lib/machine/daemon-files'
import { createDaemonLog, trimStderrLog } from 'src/lib/machine/daemon-log'
import { requestHealth } from 'src/lib/machine/health'
import type { DaemonHealth } from 'src/lib/machine/health'
import { startMachineServer } from 'src/lib/machine/http-server'
import { readIdentity } from 'src/lib/machine/identity'

/** Past the limit `setup` gives the whole self-check, so a slow machine ends in its timeout, never in an exit code. */
const SELF_CHECK_REQUEST_TIMEOUT_MS = 60_000

const { values: flags } = parseArgs({
  options: {
    port: { type: 'string', default: String(DAEMON_PORT) },
    'self-check': { type: 'boolean', default: false },
  },
})

const self = fileURLToPath(import.meta.url)

// From this file's own place, not from `homedir()`: the daemon belongs to the folder it was installed in.
const files = daemonFiles(resolve(dirname(self), '../..'))
const bundle = createHash('sha256').update(readFileSync(self)).digest('hex')

const health = (): DaemonHealth => {
  return {
    version: __INFRA_KIT_VERSION__,
    bundle,
    pid: process.pid,
    uptimeSeconds: Math.round(process.uptime()),
  }
}

const loadIdentity = () => {
  const identity = readIdentity(files.dir)

  if (identity === null) throw new Error(`no usable machine certificate in ${files.dir}`)

  return identity
}

const selfCheck = async (): Promise<void> => {
  const identity = loadIdentity()
  const server = await startMachineServer({ identity, port: 0, health, onRefused: () => {} })

  try {
    await requestHealth({ identity, port: server.port, timeoutMs: SELF_CHECK_REQUEST_TIMEOUT_MS })
  } finally {
    await server.close()
  }
}

const log = createDaemonLog(files.log)

const serve = async (): Promise<void> => {
  // launchd starts a new process within seconds, which is safer than going on in an unknown state.
  process.on('uncaughtException', (error) => {
    log('crashed', { error: error.stack ?? String(error) })
    process.exit(1)
  })

  trimStderrLog(files.stderrLog)

  const server = await startMachineServer({
    identity: loadIdentity(),
    port: Number(flags.port),
    health,
    onRefused: () => {
      log('refused')
    },
  })

  log('started', { version: __INFRA_KIT_VERSION__, pid: process.pid, port: server.port })

  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.once(signal, () => {
      log('stopped', { signal })

      void server.close().then(() => {
        process.exit(0)
      })
    })
  }
}

const start = flags['self-check'] ? selfCheck : serve

start().catch((error: NodeJS.ErrnoException) => {
  if (!flags['self-check']) log('not started', { error: error.message })

  process.stderr.write(`${error.message}\n`)
  // Not `process.exit`, which can cut the line above short. Nothing is listening, so the process ends.
  process.exitCode = error.code === 'EADDRINUSE' ? PORT_TAKEN_EXIT_CODE : 1
})
