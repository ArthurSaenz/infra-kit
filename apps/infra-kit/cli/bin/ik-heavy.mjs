#!/usr/bin/env node
// @ts-check
/**
 * `ik-heavy -- <command>` runs a heavy command (test, ts-check, eslint-check, build) only while it holds
 * one of N machine-wide slots. A slot is a TCP listen on `127.0.0.1:<PORT_BASE + index>`. The kernel
 * closes that socket when the holder dies, `kill -9` included, so no code here decides that a holder is
 * dead. `ik-heavy --status [--json]` lists the slots.
 *
 * Build-free on purpose: package scripts call it before any `dist` exists and while `build` deletes
 * `dist`. Node builtins only.
 *
 * Accepted gap: `kill -9` of this wrapper frees its slot while its command keeps running uncounted.
 */
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

// FROZEN PROTOCOL. The global bin of a consumer and the workspace bin of this repo run side by side.
// Two bins with different values form two pools, and the at-most-N rule breaks with no error.
export const PORT_BASE = 29100
export const MAX_SLOTS = 64
export const BANNER_FIELD = 'ikHeavy'
export const BANNER_VERSION = 1
export const SLOT_ENV = 'IK_HEAVY_SLOT'

/**
 * @param {number} cores
 * @returns {number} max(1, floor(cores / 4)), capped at MAX_SLOTS
 * @example
 * defaultSlotCount(14) // => 3
 */
export const defaultSlotCount = (cores) => {
  return Math.min(MAX_SLOTS, Math.max(1, Math.floor(cores / 4)))
}

const HOST = '127.0.0.1'
const CONNECT_TIMEOUT_MS = 300
const POLL_MS = 250
const POLL_JITTER_MS = 100
const FOREIGN_REPRINT_MS = 60_000
// A group signal (terminal, turbo, the subagent-qa gate) usually reached the tree already, and an
// instant second SIGINT makes vitest force-quit.
const FORWARD_DELAY_MS = 1000
const KILL_DELAY_MS = 5000
const LOG_MAX_BYTES = 1024 * 1024
const LOG_KEEP = 4
const EXIT_USAGE = 64
const EXIT_LISTEN = 70
const SIGNALS = /** @type {const} */ (['SIGINT', 'SIGTERM', 'SIGHUP'])

/**
 * @typedef {{ [BANNER_FIELD]: number, slot: number, pid: number, startedAt: number, cmd: string, cwd: string }} Banner
 * @typedef {{ state: 'free' } | { state: 'foreign' } | { state: 'held', banner: Banner }} Probe
 * @typedef {{ index: number, port: number, server: net.Server }} HeldSlot
 * @typedef {{ mode: 'slot' | 'nested' | 'nested-ancestor' | 'ci', slot: HeldSlot | null, port: number | null, waitedMs: number }} Grant
 * @typedef {{ command: string[], env: NodeJS.ProcessEnv, portBase: number, slotCount: number, logDir: string,
 *   now: () => number, interrupted: NodeJS.Signals | null }} Context
 */

/**
 * The path of the machine-level infra-kit config. `~/.infra-kit/infra-kit.json`, the same file
 * `resolveUserGlobalConfigPath` names in the CLI.
 *
 * @param {string} [home]
 * @returns {string} the absolute config path
 */
export const userConfigPath = (home = os.homedir()) => {
  return path.join(home, '.infra-kit', 'infra-kit.json')
}

/**
 * Tolerant read of `heavySlots`. The CLI's strict loader refuses a bad file; here a bad file must not
 * stop every build, so it falls back to the default with one note.
 *
 * @param {{ configPath?: string, cores?: number, warn?: (line: string) => void }} [options]
 * @returns {number} the slot count N
 */
export const readSlotCount = (options = {}) => {
  const {
    configPath = userConfigPath(),
    cores = os.availableParallelism(),
    warn = (line) => {
      return process.stderr.write(`${line}\n`)
    },
  } = options

  const fallback = defaultSlotCount(cores)
  let text

  try {
    text = fs.readFileSync(configPath, 'utf8')
  } catch {
    return fallback
  }

  /** @type {unknown} */
  let value

  try {
    value = JSON.parse(text).heavySlots
  } catch {
    warn(`ik-heavy: ${configPath} is not valid JSON; using ${fallback} slots.`)

    return fallback
  }

  if (value === undefined) return fallback
  if (Number.isInteger(value) && Number(value) >= 1 && Number(value) <= MAX_SLOTS) return Number(value)

  warn(
    `ik-heavy: ignoring heavySlots ${JSON.stringify(value)} in ${configPath} (expected 1-${MAX_SLOTS}); using ${fallback}.`,
  )

  return fallback
}

// Not $XDG_CACHE_HOME: turbo strict env mode strips it, which would split the log in two.
const defaultLogDir = () => {
  return path.join(os.homedir(), '.cache', 'infra-kit', 'heavy')
}

/**
 * @param {number} count
 * @returns {number[]} 0..count-1
 */
const range = (count) => {
  return Array.from({ length: count }, (_, index) => {
    return index
  })
}

/**
 * @param {unknown} err
 * @returns {string | undefined} the error's `code`, if any
 */
const errorCode = (err) => {
  return err && typeof err === 'object' && 'code' in err ? String(err.code) : undefined
}

/** @param {string} file */
const rotateLog = (file) => {
  for (const index of range(LOG_KEEP).reverse()) {
    const from = index === 0 ? file : `${file}.${index}`

    try {
      fs.renameSync(from, `${file}.${index + 1}`)
    } catch {
      // A missing generation, or a concurrent wrapper rotated first.
    }
  }
}

/**
 * @param {string} logDir
 * @param {Record<string, unknown>} record
 */
const writeLog = (logDir, record) => {
  try {
    const file = path.join(logDir, 'slots.jsonl')

    fs.mkdirSync(logDir, { recursive: true })
    if ((fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0) >= LOG_MAX_BYTES) rotateLog(file)
    fs.appendFileSync(file, `${JSON.stringify(record)}\n`)
  } catch {
    // The log is a diagnostic; it never fails the command.
  }
}

/**
 * @param {string} text
 * @returns {Probe} `held` for an ik-heavy banner, else `foreign`
 */
const parseBanner = (text) => {
  try {
    const banner = JSON.parse(text)

    return banner?.[BANNER_FIELD] === BANNER_VERSION && Number.isInteger(banner.pid)
      ? { state: 'held', banner }
      : { state: 'foreign' }
  } catch {
    return { state: 'foreign' }
  }
}

/**
 * Reads the banner a holder writes on connect. Refused means free; a timeout, garbage or another
 * program's reply means a foreign listener.
 *
 * @param {number} port
 * @returns {Promise<Probe>} the port's state
 */
const probePort = (port) => {
  return new Promise((resolve) => {
    const socket = net.connect({ host: HOST, port })
    let data = ''

    /** @param {Probe} probe */
    const done = (probe) => {
      socket.destroy()
      resolve(probe)
    }

    socket.setTimeout(CONNECT_TIMEOUT_MS, () => {
      return done({ state: 'foreign' })
    })

    socket.setEncoding('utf8')

    socket.on('data', (chunk) => {
      data += chunk
      if (data.length > 4096) done({ state: 'foreign' })
    })

    socket.on('end', () => {
      return done(parseBanner(data))
    })

    socket.on('error', (err) => {
      return done(errorCode(err) === 'ECONNREFUSED' ? { state: 'free' } : { state: 'foreign' })
    })
  })
}

/** @returns {Map<number, { ppid: number, pgid: number }> | null} null when `ps` fails */
const readProcessTable = () => {
  let text

  try {
    // eslint-disable-next-line sonarjs/no-os-command-from-path -- `ps` lives in /bin on macOS, /usr/bin on some Linux; only PATH finds both
    text = execFileSync('ps', ['-A', '-o', 'pid=,ppid=,pgid='], { encoding: 'utf8' })
  } catch {
    return null
  }

  /** @type {Map<number, { ppid: number, pgid: number }>} */
  const table = new Map()

  for (const line of text.split('\n')) {
    const [pid, ppid, pgid] = line.trim().split(/\s+/).map(Number)

    if (pid && ppid !== undefined && pgid !== undefined) table.set(pid, { ppid, pgid })
  }

  return table
}

/**
 * @param {Map<number, { ppid: number, pgid: number }>} table
 * @param {number} pid
 * @returns {Set<number>} every ancestor pid up to pid 1
 */
const ancestorsOf = (table, pid) => {
  const found = new Set()
  let current = table.get(pid)?.ppid

  while (current && !found.has(current)) {
    found.add(current)
    current = table.get(current)?.ppid
  }

  return found
}

/**
 * Taken at signal arrival, and still too late for a group signal: `sh -c` dies on it within
 * microseconds, before node runs this handler, and its children re-parent to pid 1 (measured). A
 * re-parented process keeps its process group, so the orphans of this wrapper's own group are roots
 * of the tree too.
 *
 * @param {number} rootPid
 * @returns {number[]} the tree's pids, the root excluded
 */
const descendantsOf = (rootPid) => {
  const table = readProcessTable()

  if (!table) return []

  const ownGroup = table.get(rootPid)?.pgid
  /** @type {Map<number, number[]>} */
  const children = new Map()
  const orphans = []

  for (const [pid, { ppid, pgid }] of table) {
    children.set(ppid, [...(children.get(ppid) ?? []), pid])
    if (ppid === 1 && pgid === ownGroup && pid !== rootPid) orphans.push(pid)
  }

  const found = [...orphans]
  const queue = [rootPid, ...orphans]

  while (queue.length > 0) {
    for (const child of children.get(/** @type {number} */ (queue.pop())) ?? []) {
      found.push(child)
      queue.push(child)
    }
  }

  return found
}

/** @param {number} pid */
const hasLiveProcess = (pid) => {
  try {
    process.kill(pid, 0)

    return true
  } catch (err) {
    return errorCode(err) === 'EPERM'
  }
}

/**
 * @param {number} pid
 * @param {NodeJS.Signals} signal
 */
const signalPid = (pid, signal) => {
  try {
    process.kill(pid, signal)
  } catch {
    // Already gone.
  }
}

/**
 * @param {number[]} pids
 * @param {number} ms
 */
const waitUntilGone = async (pids, ms) => {
  const until = Date.now() + ms

  while (pids.some(hasLiveProcess) && Date.now() < until) await sleep(50)
}

/**
 * The slot stays held until no pid of the snapshot lives. The last wait is bounded: a pid still
 * answering after SIGKILL is a reused pid or an unreaped zombie, not part of this tree.
 *
 * @param {number[]} tree
 * @param {() => NodeJS.Signals} forwardSignal read at forward time, so a signal that arrives later can still set it
 */
const stopTree = async (tree, forwardSignal) => {
  await waitUntilGone(tree, FORWARD_DELAY_MS)

  const signal = forwardSignal()

  for (const pid of tree.filter(hasLiveProcess)) signalPid(pid, signal)
  await waitUntilGone(tree, KILL_DELAY_MS)
  for (const pid of tree.filter(hasLiveProcess)) signalPid(pid, 'SIGKILL')
  await waitUntilGone(tree, KILL_DELAY_MS)
}

/** @param {NodeJS.Signals} signal */
const signalExitCode = (signal) => {
  return 128 + (os.constants.signals[signal] ?? 0)
}

/**
 * @param {Context} context
 * @param {number} index
 * @returns {Promise<HeldSlot | null>} null when the port is busy
 */
const listenOn = (context, index) => {
  const port = context.portBase + index

  /** @type {Banner} */
  const banner = {
    [BANNER_FIELD]: BANNER_VERSION,
    slot: index,
    pid: process.pid,
    startedAt: context.now(),
    cmd: context.command.join(' ').slice(0, 200),
    cwd: process.cwd(),
  }

  const server = net.createServer((socket) => {
    socket.on('error', () => {})
    socket.end(`${JSON.stringify(banner)}\n`)
  })

  return new Promise((resolve, reject) => {
    /** @param {Error} err */
    const onError = (err) => {
      return errorCode(err) === 'EADDRINUSE' ? resolve(null) : reject(err)
    }

    server.once('error', onError)
    try {
      server.listen({ host: HOST, port, exclusive: true }, () => {
        server.off('error', onError)
        resolve({ index, port, server })
      })
    } catch (err) {
      reject(err)
    }
  })
}

/**
 * Random order spreads concurrent waiters over the slots instead of racing all of them for slot 0.
 *
 * @param {Context} context
 * @returns {Promise<HeldSlot | null>} null when every slot is busy
 */
const tryAnySlot = async (context) => {
  const order = range(context.slotCount)
    .map((index) => {
      return { index, key: Math.random() }
    })
    .sort((a, b) => {
      return a.key - b.key
    })

  for (const { index } of order) {
    const held = await listenOn(context, index)

    if (held) return held
  }

  return null
}

/**
 * @param {Context} context
 * @returns {Promise<Probe[]>} one probe per slot index
 */
const probeSlots = (context) => {
  return Promise.all(
    range(context.slotCount).map((index) => {
      return probePort(context.portBase + index)
    }),
  )
}

/**
 * The env marker counts only when the banner on its port names its pid AND that pid is an ancestor.
 * An `ik heavy -- zsh` shell exports the marker too; without the ancestor check every later command in
 * that shell would skip the queue.
 *
 * @param {Context} context
 * @returns {Promise<number | null>} the holder's port
 */
const verifiedMarker = async (context) => {
  const match = /^(\d+):(\d+)$/.exec(context.env[SLOT_ENV] ?? '')

  if (!match) return null

  const port = Number(match[1])
  const pid = Number(match[2])
  const probe = await probePort(port)

  if (probe.state !== 'held' || probe.banner.pid !== pid) return null

  const parents = readProcessTable()

  return parents && ancestorsOf(parents, process.pid).has(pid) ? port : null
}

/**
 * A nested turbo inside a wrapped task loses the env marker (strict env mode strips it). When an
 * ancestor holds a busy slot, the nested call runs under that slot instead of waiting for itself.
 *
 * @param {Context} context
 * @param {Probe[]} probes
 * @returns {number | null} the ancestor's port
 */
const ancestorHolderPort = (context, probes) => {
  const parents = readProcessTable()

  if (!parents) return null

  const ancestors = ancestorsOf(parents, process.pid)

  const index = probes.findIndex((probe) => {
    return probe.state === 'held' && ancestors.has(probe.banner.pid)
  })

  return index === -1 ? null : context.portBase + index
}

/**
 * @param {Context} context
 * @param {Probe[]} probes
 * @returns {string} one stderr line naming every holder
 */
const waitLine = (context, probes) => {
  const holders = probes.map((probe, index) => {
    const port = context.portBase + index

    return probe.state === 'held'
      ? `slot ${index}: pid ${probe.banner.pid} (${probe.banner.cmd}, ${probe.banner.cwd})`
      : `slot ${index}: foreign listener on ${HOST}:${port} (find it: lsof -nP -iTCP:${port} -sTCP:LISTEN)`
  })

  return `ik-heavy: all ${context.slotCount} slots busy, waiting. ${holders.join('; ')}`
}

/** @param {Probe[]} probes */
const allForeign = (probes) => {
  return probes.every((probe) => {
    return probe.state === 'foreign'
  })
}

/**
 * Waits with no deadline. No FIFO: every poll races the other waiters for whichever slot freed.
 *
 * @param {Context} context
 * @returns {Promise<Grant | null>} null when a signal arrived while waiting
 */
const acquire = async (context) => {
  const startedAt = context.now()
  let lastLineAt = Number.NaN

  while (!context.interrupted) {
    const held = await tryAnySlot(context)

    if (held) return { mode: 'slot', slot: held, port: held.port, waitedMs: context.now() - startedAt }

    if (Number.isNaN(lastLineAt)) {
      const probes = await probeSlots(context)
      const ancestorPort = ancestorHolderPort(context, probes)

      if (ancestorPort !== null) return { mode: 'nested-ancestor', slot: null, port: ancestorPort, waitedMs: 0 }
      process.stderr.write(`${waitLine(context, probes)}\n`)
      lastLineAt = context.now()
    } else if (context.now() - lastLineAt >= FOREIGN_REPRINT_MS) {
      const probes = await probeSlots(context)

      if (allForeign(probes)) process.stderr.write(`${waitLine(context, probes)}\n`)
      lastLineAt = context.now()
    }

    await sleep(POLL_MS + Math.random() * POLL_JITTER_MS)
  }

  return null
}

/**
 * @param {Context} context
 * @param {Grant} grant
 * @returns {NodeJS.ProcessEnv} the env plus the marker when this wrapper holds a slot
 */
const childEnv = (context, grant) => {
  return grant.slot ? { ...context.env, [SLOT_ENV]: `${grant.slot.port}:${process.pid}` } : context.env
}

/**
 * @param {Context} context
 * @param {Grant} grant
 * @param {number} startedAt
 */
const logRecord = (context, grant, startedAt) => {
  return {
    slot: grant.slot?.index ?? null,
    port: grant.port,
    pid: process.pid,
    cwd: process.cwd(),
    cmd: context.command.join(' '),
    mode: grant.mode,
    startedAt,
  }
}

/**
 * The signal to forward after a child's exit, or null for an ordinary exit. A shell that dies of a
 * signal may exit with code 128+n instead, so 129, 130 and 143 count too. That code does not name the
 * signal (macOS `sh` exits 129 on SIGINT, measured), so such an exit forwards SIGTERM.
 *
 * @param {number | null} code
 * @param {NodeJS.Signals | null} signal
 * @returns {NodeJS.Signals | null} the signal to forward to the rest of the tree
 */
const interruptSignal = (code, signal) => {
  if (signal) return signal

  const fromCode = SIGNALS.some((name) => {
    return code === signalExitCode(name)
  })

  return fromCode ? 'SIGTERM' : null
}

/**
 * Runs the command in this process group with inherited stdio, and releases the slot only when the
 * tree is gone. One stop path, started by whichever comes first: this wrapper's SIGINT/SIGTERM/SIGHUP,
 * or the child's exit by a signal. Under load the child's `exit` event can arrive before this
 * wrapper's own handler for the same group signal, so the release must not depend on that order.
 * An ordinary exit (no signal, code not 128+n) releases at once and sweeps nothing: a background
 * process the command leaves behind on purpose must not hold the slot.
 *
 * @param {Context} context
 * @param {Grant} grant
 * @param {(handler: (signal: NodeJS.Signals) => void) => void} onSignal
 * @returns {Promise<number>} the exit code
 */
const execute = (context, grant, onSignal) => {
  return new Promise((resolve) => {
    const startedAt = context.now()
    const logged = grant.mode !== 'ci'
    let finished = false
    /** @type {Promise<void> | null} */
    let stopping = null
    let exitCode = 0
    /** @type {NodeJS.Signals} */
    let forward = 'SIGTERM'

    /** @param {number} exit */
    const finish = (exit) => {
      if (finished) return
      finished = true
      if (logged) {
        writeLog(context.logDir, {
          event: 'end',
          ...logRecord(context, grant, startedAt),
          waitedMs: grant.waitedMs,
          ranMs: context.now() - startedAt,
          exit,
        })
      }
      resolve(exit)
    }

    if (logged)
      writeLog(context.logDir, { event: 'start', ...logRecord(context, grant, startedAt), waitedMs: grant.waitedMs })

    const [file = '', ...args] = context.command
    const child = spawn(file, args, { stdio: 'inherit', env: childEnv(context, grant) })

    /** @param {NodeJS.Signals} signal */
    const stopOnce = (signal) => {
      if (stopping) return
      forward = signal

      const snapshot = descendantsOf(process.pid)
      const tree = snapshot.length > 0 ? snapshot : [child.pid ?? 0].filter(Boolean)

      stopping = stopTree(tree, () => {
        return forward
      }).then(() => {
        return finish(exitCode)
      })
    }

    child.on('error', (err) => {
      const code = errorCode(err)

      process.stderr.write(`ik-heavy: ${file}: ${code === 'ENOENT' ? 'command not found' : err.message}\n`)
      finish(code === 'ENOENT' ? 127 : 126)
    })

    child.on('exit', (code, signal) => {
      if (stopping) return
      exitCode = code ?? signalExitCode(signal ?? 'SIGTERM')

      const interrupt = interruptSignal(code, signal)

      if (interrupt) stopOnce(interrupt)
      else finish(exitCode)
    })

    // The wrapper's own signal is the one the tree really got; it replaces a forward guessed from an
    // exit code, as long as it arrives before the forward delay ends.
    onSignal((signal) => {
      exitCode = signalExitCode(signal)
      if (stopping) forward = signal
      else stopOnce(signal)
    })
  })
}

/**
 * @param {{ portBase: number, slotCount: number, json: boolean }} options
 * @returns {Promise<number>} the exit code
 */
const printStatus = async ({ portBase, slotCount, json }) => {
  const probes = await Promise.all(
    range(MAX_SLOTS).map((index) => {
      return probePort(portBase + index)
    }),
  )

  const slots = probes
    .map((probe, index) => {
      return {
        slot: index,
        port: portBase + index,
        state: probe.state,
        ...(probe.state === 'held'
          ? { pid: probe.banner.pid, startedAt: probe.banner.startedAt, cmd: probe.banner.cmd, cwd: probe.banner.cwd }
          : {}),
      }
    })
    .filter((row) => {
      return row.slot < slotCount || row.state !== 'free'
    })

  const text = json
    ? JSON.stringify({ slotCount, portBase, slots })
    : [
        `ik-heavy: ${slotCount} slots on ${HOST}:${portBase}-${portBase + slotCount - 1}`,
        ...slots.map((row) => {
          const holder = 'pid' in row ? ` pid ${row.pid} ${row.cmd} (${row.cwd})` : ''

          return `slot ${row.slot} (${row.port}): ${row.state}${holder}`
        }),
      ].join('\n')

  await new Promise((resolve) => {
    return process.stdout.write(`${text}\n`, resolve)
  })

  return 0
}

const USAGE = 'usage: ik-heavy -- <command> [args...] | ik-heavy --status [--json]'

/**
 * @param {Context} context
 * @param {(handler: (signal: NodeJS.Signals) => void) => void} onSignal
 * @returns {Promise<number>} the exit code
 */
const runCommand = async (context, onSignal) => {
  if (context.env.CI) return execute(context, { mode: 'ci', slot: null, port: null, waitedMs: 0 }, onSignal)

  const markerPort = await verifiedMarker(context)

  if (markerPort !== null)
    return execute(context, { mode: 'nested', slot: null, port: markerPort, waitedMs: 0 }, onSignal)

  const grant = await acquire(context)

  if (!grant) return signalExitCode(/** @type {NodeJS.Signals} */ (context.interrupted))

  try {
    return await execute(context, grant, onSignal)
  } finally {
    grant.slot?.server.close()
  }
}

/**
 * @param {{ argv?: string[], env?: NodeJS.ProcessEnv, portBase?: number, slotCount?: number, logDir?: string,
 *   now?: () => number }} [options]
 * @returns {Promise<number>} the exit code
 * @example
 * await main({ argv: ['--', 'pnpm', 'run', 'build'] }) // => the build's exit code
 */
export const main = async (options = {}) => {
  const {
    argv = process.argv.slice(2),
    env = process.env,
    portBase = PORT_BASE,
    logDir = defaultLogDir(),
    now = Date.now,
  } = options

  const slotCount = options.slotCount ?? readSlotCount()

  if (argv[0] === '--status') return printStatus({ portBase, slotCount, json: argv.includes('--json') })
  if (argv[0] !== '--' || argv.length < 2) {
    process.stderr.write(`${USAGE}\n`)

    return EXIT_USAGE
  }

  /** @type {Context} */
  const context = { command: argv.slice(1), env, portBase, slotCount, logDir, now, interrupted: null }

  /** @type {(signal: NodeJS.Signals) => void} */
  let handler = (signal) => {
    context.interrupted = signal
  }

  /** @type {Array<[NodeJS.Signals, () => void]>} */
  const listeners = SIGNALS.map((signal) => {
    return [
      signal,
      () => {
        return handler(signal)
      },
    ]
  })

  for (const [signal, listener] of listeners) process.on(signal, listener)
  try {
    return await runCommand(context, (next) => {
      handler = next
    })
  } catch (err) {
    process.stderr.write(
      `ik-heavy: cannot listen on ${HOST} (${errorCode(err) ?? String(err)}). A slot is a loopback TCP listen; in a Claude Code sandbox, allow it with sandbox.network.allowLocalBinding.\n`,
    )

    return EXIT_LISTEN
  } finally {
    for (const [signal, listener] of listeners) process.off(signal, listener)
  }
}

/** @returns {boolean} true when node runs this file, not an importer */
const runsAsEntryPoint = () => {
  try {
    return fs.realpathSync(process.argv[1] ?? '') === fs.realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (runsAsEntryPoint()) {
  void main().then((code) => {
    return process.exit(code)
  })
}
