import { spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { setTimeout as sleep } from 'node:timers/promises'

import { SLOT_ENV } from '../../ik-heavy.mjs'

const FIXTURE = path.join(import.meta.dirname, '..', 'fixtures', 'run-pool.mjs')
const BLOCK = 8

export interface LogRecord {
  event: 'start' | 'end'
  slot: number | null
  port: number | null
  pid: number
  cmd: string
  mode: string
  startedAt: number
  waitedMs: number
  ranMs?: number
  exit?: number
}

export interface Pool {
  portBase: number
  logDir: string
  dir: string
}

export interface Wrapper {
  pid: number
  exited: Promise<number | null>
  stderr: () => string
  stdout: () => string
}

/**
 * The test process may itself run under a slot (a wrapped `test` script) or in CI. Either would turn
 * every spawned wrapper into a nested or CI run and make the slot assertions vacuous.
 */
export const cleanEnv = (base: NodeJS.ProcessEnv, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => {
  const env = { ...base, ...extra }

  if (!(SLOT_ENV in extra)) delete env[SLOT_ENV]
  delete env.CI

  return env
}

const tryListen = (port: number): Promise<net.Server | null> => {
  return new Promise((resolve) => {
    const server = net.createServer()

    server.once('error', () => {
      return resolve(null)
    })

    server.listen({ host: '127.0.0.1', port, exclusive: true }, () => {
      return resolve(server)
    })
  })
}

/**
 * A free block below 29100 and below the ephemeral range, probed per run: parallel worktrees run this
 * suite at once, and a fixed base would make their wrappers share slots.
 */
export const probePortBase = async (attemptsLeft = 20): Promise<number> => {
  const base = 20_000 + Math.floor(Math.random() * 8000)

  const servers = await Promise.all(
    Array.from({ length: BLOCK }, (_, index) => {
      return tryListen(base + index)
    }),
  )

  await Promise.all(
    servers.map((server) => {
      return (
        server &&
        new Promise((resolve) => {
          return server.close(resolve)
        })
      )
    }),
  )

  if (servers.every(Boolean)) return base
  if (attemptsLeft <= 1) throw new Error('no free block of 8 loopback ports')

  return probePortBase(attemptsLeft - 1)
}

export const createPool = async (): Promise<Pool> => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ik-heavy-'))

  return { portBase: await probePortBase(), logDir: path.join(dir, 'log'), dir }
}

export const removePool = (pool: Pool): void => {
  fs.rmSync(pool.dir, { recursive: true, force: true })
}

export const fixtureArgv = (pool: Pool, slotCount: number, args: string[]): string[] => {
  return [FIXTURE, String(pool.portBase), String(slotCount), pool.logDir, ...args]
}

export const startWrapper = (
  pool: Pool,
  slotCount: number,
  args: string[],
  options: { env?: NodeJS.ProcessEnv; detached?: boolean } = {},
): Wrapper => {
  const child = spawn(process.execPath, fixtureArgv(pool, slotCount, args), {
    env: cleanEnv(process.env, options.env),
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: options.detached ?? false,
  })

  let stderr = ''
  let stdout = ''

  child.stderr.setEncoding('utf8')
  child.stdout.setEncoding('utf8')

  child.stderr.on('data', (chunk: string) => {
    stderr += chunk
  })

  child.stdout.on('data', (chunk: string) => {
    stdout += chunk
  })

  return {
    pid: child.pid!,
    exited: new Promise((resolve) => {
      return child.on('close', (code) => {
        return resolve(code)
      })
    }),
    stderr: () => {
      return stderr
    },
    stdout: () => {
      return stdout
    },
  }
}

export const readLog = (pool: Pool): LogRecord[] => {
  try {
    return fs
      .readFileSync(path.join(pool.logDir, 'slots.jsonl'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        return JSON.parse(line) as LogRecord
      })
  } catch {
    return []
  }
}

export const waitFor = async (check: () => boolean, timeoutMs = 15_000): Promise<void> => {
  const until = Date.now() + timeoutMs

  while (!check()) {
    if (Date.now() > until) throw new Error('waitFor: condition not met in time')
    await sleep(25)
  }
}

export const hasLiveProcess = (pid: number): boolean => {
  try {
    process.kill(pid, 0)

    return true
  } catch {
    return false
  }
}

/** The largest number of slot holders at one instant, from the log's line order. */
export const maxConcurrentHolders = (records: LogRecord[]): number => {
  let open = 0
  let max = 0

  for (const record of records.filter((entry) => {
    return entry.mode === 'slot'
  })) {
    open += record.event === 'start' ? 1 : -1
    max = Math.max(max, open)
  }

  return max
}
