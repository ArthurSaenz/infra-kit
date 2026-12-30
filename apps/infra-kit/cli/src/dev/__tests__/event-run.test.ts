import { spawn } from 'node:child_process'
import { once } from 'node:events'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type { EventStart } from 'src/dev/event-protocol'
import { EventRun } from 'src/dev/event-run'
import type { EventRunDeps, EventRunOptions } from 'src/dev/event-run'

import { canBind, createTempTracker, getFreePort, makeApiFixture } from './fixtures'
import { buildEventChild, hasLiveProcess } from './session/harness'

const bundles = createTempTracker()
const temp = createTempTracker()
let childPath = ''
let appPath = ''
const started: EventRun[] = []
const written: Array<{ text: string; level: string | undefined }> = []

beforeAll(async () => {
  // Outside this package on purpose: the shipped child runs from the session's folder, with no `node_modules`.
  childPath = await buildEventChild(bundles.register(fs.mkdtempSync(path.join(os.tmpdir(), 'ik-event-child-'))))
}, 60_000)

beforeEach(() => {
  appPath = temp.register(makeApiFixture())
  written.length = 0
})

afterEach(async () => {
  for (const run of started.splice(0)) await run.close()
  temp.cleanup()
})

afterAll(() => {
  bundles.cleanup()
})

const makeRun = (options: Partial<EventRunOptions> = {}, deps?: EventRunDeps): EventRun => {
  const run = new EventRun(
    {
      appPath,
      appName: 'testapp',
      tag: 'testapp/api',
      prefixUrl: '/api/v1',
      port: undefined,
      childPath,
      capturesOutput: true,
      sink: {
        write: (_service, text, meta) => {
          written.push({ text, level: meta?.level })
        },
      },
      onRequestLog: () => {},
      onFault: () => {},
      onUnexpectedExit: () => {},
      ...options,
    },
    deps,
  )

  started.push(run)

  return run
}

/** Replace the handler module. Every route of the fixture is there, so the boot never fails for a missing one. */
const writeHandler = (ping: string, topLevel = ''): void => {
  fs.writeFileSync(
    path.join(appPath, 'dist', 'handler.js'),
    `${topLevel}
export const ping = async (event) => { ${ping} }
export const echo = ping
export const item = ping
`,
  )
}

const PID = 'return { statusCode: 200, body: JSON.stringify({ pid: process.pid }) }'

const readPid = async (port: number): Promise<number> => {
  const answer = (await (await fetch(`http://127.0.0.1:${port}/api/v1/ping`)).json()) as { pid: number }

  return answer.pid
}

const rejection = (promise: Promise<unknown>): Promise<unknown> => {
  return promise.then(
    () => {
      return 'resolved'
    },
    (error: unknown) => {
      return error
    },
  )
}

describe('a boot', () => {
  it('serves the handlers from another process on the configured port, and frees both on close', async () => {
    writeHandler(PID)

    const port = await getFreePort()
    const onRequestLog = vi.fn()
    const run = makeRun({ port, onRequestLog })

    expect(await run.start()).toBe(port)
    expect(run.getRegisteredRoutes()).toEqual(['GET /api/v1/item/:id', 'GET /api/v1/ping', 'POST /api/v1/echo'])

    const pid = await readPid(port)

    expect(pid).not.toBe(process.pid)

    await vi.waitFor(() => {
      expect(onRequestLog).toHaveBeenCalledWith({
        method: 'GET',
        path: '/api/v1/ping',
        status: 200,
        ms: expect.any(Number),
      })
    })

    const health = await fetch(`http://127.0.0.1:${port}/__health`)

    expect(await health.json()).toEqual({ status: 'ok', app: 'testapp', port })

    await run.close()

    expect(hasLiveProcess(pid)).toBe(false)
    expect(await canBind(port)).toBe(true)
  })

  it('falls back to a free port when the configured one is taken', async () => {
    const port = await makeRun().start()

    expect(await makeRun({ port }).start()).not.toBe(port)
  })

  it('rejects with the error of a module that throws, and leaves no process', async () => {
    writeHandler(PID, "throw new TypeError('config is missing')")

    const run = makeRun()

    expect(String(await rejection(run.start()))).toBe('TypeError: config is missing')
  })

  it('rejects with the output of a module that exits', async () => {
    writeHandler(PID, "console.error('no database url'); process.exit(3)")

    const error = String(await rejection(makeRun().start()))

    expect(error).toContain('exited (code 3) before it listened')
    expect(error).toContain('no database url')
  })

  it('rejects at once for a rejection nobody handles while the module loads', async () => {
    writeHandler(PID, "Promise.reject(new Error('stray')); await new Promise((r) => setTimeout(r, 20_000))")

    expect(String(await rejection(makeRun().start()))).toBe('Error: stray')
  })

  it('gives up after its limit when a module never finishes loading', async () => {
    writeHandler(PID, 'setInterval(() => {}, 1000); await new Promise(() => {})')

    expect(String(await rejection(makeRun({}, { bootTimeoutMs: 700 }).start()))).toContain(
      'did not listen within 700ms',
    )
  })

  it('close() ends a boot that never finishes', async () => {
    writeHandler(PID, 'setInterval(() => {}, 1000); await new Promise(() => {})')

    const run = makeRun()
    const start = rejection(run.start())

    await run.close()

    expect(String(await start)).toContain('closed during boot')
  })

  it('does not start once it was closed', async () => {
    const spawn = vi.fn()
    const run = makeRun({}, { spawn })

    await run.close()

    expect(String(await rejection(run.start()))).toContain('closed during boot')
    expect(spawn).not.toHaveBeenCalled()
  })
})

describe('a running child', () => {
  it('files what a handler prints under the level it declared', async () => {
    writeHandler(
      `console.log('one'); console.warn('two'); console.error('three'); process.stdout.write('four\\n'); ${PID}`,
    )

    await readPid(await makeRun().start())

    await vi.waitFor(() => {
      expect(written).toEqual(
        expect.arrayContaining([
          { text: 'one', level: 'info' },
          { text: 'two', level: 'warn' },
          { text: 'three', level: 'error' },
          { text: 'four', level: 'info' },
        ]),
      )
    })
  })

  it('reports a stray rejection as a fault and keeps serving', async () => {
    writeHandler(`Promise.reject(new Error('stray')); ${PID}`)

    const onFault = vi.fn()
    const onUnexpectedExit = vi.fn()
    const port = await makeRun({ onFault, onUnexpectedExit }).start()
    const pid = await readPid(port)

    await vi.waitFor(() => {
      expect(onFault).toHaveBeenCalledWith(expect.stringContaining('unhandledRejection: stray'))
    })

    expect(await readPid(port)).toBe(pid)
    expect(onUnexpectedExit).not.toHaveBeenCalled()
  })

  it('reports a handler that ends the process', async () => {
    writeHandler('process.exit(4)')

    const onUnexpectedExit = vi.fn()
    const port = await makeRun({ onUnexpectedExit }).start()

    await fetch(`http://127.0.0.1:${port}/api/v1/ping`).catch(() => {})

    await vi.waitFor(() => {
      expect(onUnexpectedExit).toHaveBeenCalledWith(expect.stringContaining('code=4'))
    })
  })

  it('keeps every line of a handler that prints much and then ends the process, a last one without an end too', async () => {
    const lines = 20_000

    writeHandler(`for (let i = 0; i < ${lines}; i++) console.log('line ' + i)
process.stderr.write('last words'); process.exit(3)`)

    const onUnexpectedExit = vi.fn()
    const port = await makeRun({ onUnexpectedExit }).start()

    await fetch(`http://127.0.0.1:${port}/api/v1/ping`).catch(() => {})

    await vi.waitFor(() => {
      expect(written.at(-1)).toEqual({ text: 'last words', level: 'warn' })
    }, 10_000)

    expect(
      written.filter(({ text }) => {
        return text.startsWith('line ')
      }),
    ).toHaveLength(lines)
  })

  it('gives the handler no channel to the runner, as AWS gives it none', async () => {
    writeHandler('return { statusCode: 200, body: JSON.stringify({ send: typeof process.send }) }')

    const port = await makeRun().start()

    expect(await (await fetch(`http://127.0.0.1:${port}/api/v1/ping`)).json()).toEqual({ send: 'undefined' })
  })

  it('names its process in the log, for tools that ask by pid', async () => {
    writeHandler(PID)

    const port = await makeRun().start()

    expect(written).toContainEqual({ text: `process ${await readPid(port)} serves on port ${port}`, level: 'info' })
  })

  it('stops at once while a handler blocks its loop, and takes what the app spawned with it', async () => {
    writeHandler(
      `if (event.queryStringParameters?.block) for (;;) {}
return { statusCode: 200, body: JSON.stringify({ pid: process.pid, grandchild: grandchild.pid }) }`,
      `import { spawn } from 'node:child_process'
const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
process.on('SIGTERM', () => {})`,
    )

    const run = makeRun()
    const port = await run.start()

    const { pid, grandchild } = (await (await fetch(`http://127.0.0.1:${port}/api/v1/ping`)).json()) as {
      pid: number
      grandchild: number
    }

    void fetch(`http://127.0.0.1:${port}/api/v1/ping?block=1`).catch(() => {})

    await new Promise((resolve) => {
      setTimeout(resolve, 200)
    })

    const begin = Date.now()

    await run.close()

    // The default grace of `superviseChild` is 5 s.
    expect(Date.now() - begin).toBeLessThan(3000)
    expect(hasLiveProcess(pid)).toBe(false)
    expect(hasLiveProcess(grandchild)).toBe(false)
  })
})

describe('a child whose runner is gone before it starts', () => {
  it('ends itself', async () => {
    const start: EventStart = {
      // Alive, but not the parent: what a child sees after its parent died and another process took it over.
      runnerPid: process.ppid,
      capturesOutput: false,
      tag: 'testapp/api',
      controllersPath: appPath,
      prefixUrl: '/api/v1',
      appName: 'testapp',
    }

    const child = spawn(process.execPath, [childPath, JSON.stringify(start)], { detached: true, stdio: 'ignore' })

    const [, signal] = (await once(child, 'exit')) as [number | null, NodeJS.Signals | null]

    expect(signal).toBe('SIGKILL')
  })
})
