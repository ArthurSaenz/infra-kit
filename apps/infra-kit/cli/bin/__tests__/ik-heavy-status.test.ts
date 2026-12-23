import net from 'node:net'
import process from 'node:process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { main } from '../ik-heavy.mjs'
import type { Pool } from './helpers/pool'
import { cleanEnv, createPool, removePool, startWrapper, waitFor } from './helpers/pool'

let pool: Pool
const servers: net.Server[] = []
const sockets: net.Socket[] = []

beforeEach(async () => {
  pool = await createPool()
})

afterEach(async () => {
  vi.restoreAllMocks()
  for (const socket of sockets.splice(0)) socket.destroy()

  await Promise.all(
    servers.splice(0).map((server) => {
      return new Promise((resolve) => {
        return server.close(resolve)
      })
    }),
  )

  removePool(pool)
})

/** A listener that is not an ik-heavy holder: it accepts and, with `silent`, never writes. */
const listenForeign = (port: number): Promise<void> => {
  const server = net.createServer((socket) => {
    sockets.push(socket)
    socket.on('error', () => {})
    socket.end('not a banner\n')
  })

  servers.push(server)

  return new Promise((resolve) => {
    server.listen({ host: '127.0.0.1', port, exclusive: true }, resolve)
  })
}

const listenSilent = (port: number): Promise<void> => {
  const server = net.createServer((socket) => {
    sockets.push(socket)
    socket.on('error', () => {})
  })

  servers.push(server)

  return new Promise((resolve) => {
    server.listen({ host: '127.0.0.1', port, exclusive: true }, resolve)
  })
}

const captureStderr = (): string[] => {
  const lines: string[] = []

  vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
    lines.push(...String(chunk).split('\n').filter(Boolean))

    return true
  })

  return lines
}

const hasHolder = (status: { slots: Array<{ state: string }> }): boolean => {
  return status.slots.some((slot) => {
    return slot.state === 'held'
  })
}

const statusOf = async (slotCount: number) => {
  const wrapper = startWrapper(pool, slotCount, ['--status', '--json'])

  await expect(wrapper.exited).resolves.toBe(0)

  return JSON.parse(wrapper.stdout()) as {
    slotCount: number
    portBase: number
    slots: Array<{
      slot: number
      port: number
      state: string
      pid?: number
      startedAt?: number
      cmd?: string
      cwd?: string
    }>
  }
}

// The holder is a separate process; poll until its listen is up.
const statusWithHolder = async (
  slotCount: number,
  attemptsLeft = 100,
): Promise<Awaited<ReturnType<typeof statusOf>>> => {
  const status = await statusOf(slotCount)

  if (hasHolder(status) || attemptsLeft <= 1) return status

  await new Promise((resolve) => {
    setTimeout(resolve, 50)
  })

  return statusWithHolder(slotCount, attemptsLeft - 1)
}

describe('aC13: status', () => {
  it('lists a holder with pid, start time, command and cwd, and a foreign listener as foreign', async () => {
    // The foreign listener binds first: the holder picks a random free slot, so it would otherwise take this port half the time.
    await listenForeign(pool.portBase + 1)

    const holder = startWrapper(pool, 2, ['--', process.execPath, '-e', 'setTimeout(() => {}, 60000)'])
    const status = await statusWithHolder(2)

    const held = status.slots.find((slot) => {
      return slot.state === 'held'
    })

    expect(status).toMatchObject({ slotCount: 2, portBase: pool.portBase })
    expect(held).toMatchObject({ slot: expect.any(Number), pid: holder.pid, cwd: process.cwd() })
    expect(held!.cmd).toContain('setTimeout')
    expect(typeof held!.startedAt).toBe('number')

    expect(
      status.slots.find((slot) => {
        return slot.port === pool.portBase + 1
      })?.state,
    ).toBe('foreign')

    process.kill(holder.pid, 'SIGTERM')
    await holder.exited
  })

  it('times a banner connect out at about 300 ms: a listener that never writes reads as foreign', async () => {
    await listenSilent(pool.portBase)

    const startedAt = Date.now()
    const status = await statusOf(1)
    const elapsed = Date.now() - startedAt

    expect(status.slots[0]).toMatchObject({ slot: 0, state: 'foreign' })
    // A connect that never times out would hang the test; one that gives up at once finishes in tens of ms
    // after the process start, so the floor is the 300 ms timeout less the process start already counted.
    expect(elapsed).toBeGreaterThanOrEqual(250)
    expect(elapsed).toBeLessThan(5000)
  })
})

describe('aC13: the wait line', () => {
  it('prints one line naming the holder and does not reprint after 60 s while a real holder is among the busy slots', async () => {
    const holder = startWrapper(pool, 1, ['--', process.execPath, '-e', 'setTimeout(() => {}, 60000)'])

    await waitFor(() => {
      return holder.pid > 0
    })

    await new Promise((resolve) => {
      setTimeout(resolve, 700)
    })

    const lines = captureStderr()
    let clock = 0

    const waiting = main({
      argv: ['--', process.execPath, '-e', ''],
      env: cleanEnv(process.env),
      portBase: pool.portBase,
      slotCount: 1,
      logDir: pool.logDir,
      now: () => {
        return clock
      },
    })

    await waitFor(() => {
      return lines.length >= 1
    })

    clock += 61_000

    await new Promise((resolve) => {
      setTimeout(resolve, 800)
    })

    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(/^ik-heavy: all 1 slots busy, waiting\. slot 0: pid \d+ \(/)
    expect(lines[0]).toContain(String(holder.pid))
    expect(lines[0]).toContain('setTimeout')

    process.kill(holder.pid, 'SIGTERM')
    await holder.exited
    await expect(waiting).resolves.toBe(0)
  })

  it('reprints with the lsof command after 60 s when every busy slot is foreign', async () => {
    await listenForeign(pool.portBase)

    const lines = captureStderr()
    let clock = 0

    const waiting = main({
      argv: ['--', process.execPath, '-e', ''],
      env: cleanEnv(process.env),
      portBase: pool.portBase,
      slotCount: 1,
      logDir: pool.logDir,
      now: () => {
        return clock
      },
    })

    const lsof = `lsof -nP -iTCP:${pool.portBase} -sTCP:LISTEN`

    await waitFor(() => {
      return lines.length >= 1
    })

    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain(lsof)

    clock += 61_000

    await waitFor(() => {
      return lines.length >= 2
    })

    expect(lines[1]).toContain(lsof)

    await Promise.all(
      servers.splice(0).map((server) => {
        return new Promise((resolve) => {
          return server.close(resolve)
        })
      }),
    )

    for (const socket of sockets.splice(0)) socket.destroy()
    await expect(waiting).resolves.toBe(0)
  })
})
