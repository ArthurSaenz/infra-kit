import * as fs from 'node:fs'
import * as path from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import { createTempTracker, makeMonorepo } from './fixtures'
import { Session, bundleSession, countSockets, hasLiveProcess, waitFor } from './session/harness'
import type { SocketCounter } from './session/harness'

/**
 * @fileoverview
 * A backend that opens a database client at module level must not keep the client of its previous version after
 * a watch restart. A local TCP server stands in for the database and counts the open sockets.
 */

const CYCLES = 5

const bundles = createTempTracker()
const temp = createTempTracker()
let outDir = ''
let session: Session | undefined
let database: SocketCounter | undefined

beforeAll(async () => {
  outDir = await bundleSession(bundles)
}, 60_000)

afterEach(async () => {
  await session?.stop()
  database?.close()
  temp.cleanup()
})

afterAll(() => {
  bundles.cleanup()
})

/** A client made at import that connects on first use and never closes, as a pooled database driver does. */
const handlerSource = (version: number, port: number): string => {
  return `import net from 'node:net'
const client = {
  connection: undefined,
  connect() {
    this.connection ??= new Promise((resolve, reject) => {
      const socket = net.connect(${port}, '127.0.0.1', () => resolve(socket))
      socket.on('error', reject)
      setInterval(() => socket.write('ping'), 200)
    })
    return this.connection
  },
}
export const ping = async () => {
  await client.connect()
  return { statusCode: 200, body: JSON.stringify({ version: ${version}, pid: process.pid }) }
}
`
}

describe('a watch restart', () => {
  it.each([
    ['event', false],
    ['mixed', true],
  ])(
    'leaves no socket of the previous version open: %s',
    async (_runtime, web) => {
      const root = fs.realpathSync(
        temp.register(makeMonorepo([{ name: 'leaky', packageName: 'leaky-api', withHandler: true, web }])),
      )

      const handler = path.join(root, 'apps', 'leaky', 'api', 'dist', 'handler.js')
      const counter = await countSockets()

      database = counter
      fs.writeFileSync(handler, handlerSource(0, counter.port))

      const running = new Session(outDir, { root, logDir: path.join(root, 'logs'), closure: ['leaky-api'] })

      session = running
      await running.ready()

      const openAfterCycle: number[] = []
      let pid = 0

      for (let cycle = 0; cycle < CYCLES; cycle++) {
        const answer = await running.get<{ version: number; pid: number }>('leaky', '/api/v1/ping')

        expect(answer.version).toBe(cycle)
        pid = answer.pid

        await running.restartAfter(() => {
          fs.writeFileSync(handler, handlerSource(cycle + 1, counter.port))
        })

        // The kernel closes the sockets of a dead process a moment after its exit.
        await waitFor(
          () => {
            return 'the sockets to close'
          },
          () => {
            return counter.open() <= 1 ? true : undefined
          },
          2000,
        ).catch(() => {})

        openAfterCycle.push(counter.open())
      }

      expect(
        openAfterCycle.filter((open) => {
          return open > 1
        }),
        `open sockets after each cycle: ${openAfterCycle.join(', ')}`,
      ).toEqual([])

      await running.stop()

      await waitFor(
        () => {
          return `no open socket; ${counter.open()} left`
        },
        () => {
          return counter.open() === 0 ? true : undefined
        },
        2000,
      )

      expect(hasLiveProcess(pid)).toBe(false)
    },
    90_000,
  )
})
