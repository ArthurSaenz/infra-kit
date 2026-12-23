import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import type { Pool } from './helpers/pool'
import { cleanEnv, createPool, fixtureArgv, readLog, removePool, startWrapper, waitFor } from './helpers/pool'

// SERIAL project (vitest.config.ts): the assertion is a wall-clock bound that full-suite load would race.

let pool: Pool

beforeEach(async () => {
  pool = await createPool()
})

afterEach(() => {
  removePool(pool)
})

describe('aC3: the kernel frees a slot when its holder dies', () => {
  it('starts the waiter within 1000 ms of a kill -9 on the holder', async () => {
    // Detached so the holder's own `sleep` can be cleaned up through its group after the test.
    const holder = startWrapper(pool, 1, ['--', 'sleep', '30'], { detached: true })

    try {
      await waitFor(() => {
        return readLog(pool).length === 1
      })

      const status = JSON.parse(
        execFileSync(process.execPath, fixtureArgv(pool, 1, ['--status', '--json']), {
          env: cleanEnv(process.env),
          encoding: 'utf8',
        }),
      )

      expect(status.slots[0]).toMatchObject({ state: 'held', pid: holder.pid })

      const waiter = startWrapper(pool, 1, ['--', 'true'])

      await waitFor(() => {
        return waiter.stderr().includes('waiting')
      })

      const killTime = Date.now()

      process.kill(holder.pid, 'SIGKILL')

      expect(await waiter.exited).toBe(0)
      const waiterStart = readLog(pool).find((record) => {
        return record.event === 'start' && record.pid === waiter.pid
      })!

      expect(waiterStart.mode).toBe('slot')
      expect(waiterStart.startedAt - killTime).toBeLessThan(1000)
    } finally {
      try {
        process.kill(-holder.pid, 'SIGKILL')
      } catch {
        // The group is already gone.
      }
    }
  })

  it('has no age-based release path in the bin', () => {
    const source = fs.readFileSync(path.join(import.meta.dirname, '..', 'ik-heavy.mjs'), 'utf8')

    expect(source).not.toMatch(/staleMs|mtime|steal|maxAge|ageMs/i)
  })
})
