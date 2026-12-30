import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { MixedRun } from 'src/dev/mixed-run'
import type { MixedRunDeps, MixedRunOptions } from 'src/dev/mixed-run'
import type { BackendRunner } from 'src/dev/runner-types'

import { canBind, createTempTracker, getFreePort, makeMonorepo } from './fixtures'
import { buildEventChild, hasLiveProcess } from './session/harness'

interface WebHealth {
  buildId: string
  pid: number
  grandchild: number
}

const temp = createTempTracker()
const bundles = createTempTracker()
let childPath = ''
let appPath = ''
const started: MixedRun[] = []

const makeRun = (options: Partial<MixedRunOptions> = {}, deps?: MixedRunDeps): MixedRun => {
  const run = new MixedRun(
    {
      appPath,
      tag: 'mixy/api',
      appName: 'mixy',
      port: undefined,
      childPath,
      capturesOutput: true,
      sink: { write: () => {} },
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

const health = async (port: number): Promise<WebHealth> => {
  return (await (await fetch(`http://127.0.0.1:${port}/__health`)).json()) as WebHealth
}

const writeServer = (source: string): void => {
  fs.writeFileSync(path.join(appPath, 'dist', 'controllers_server', 'server.js'), source)
}

/** A server that records its pid, listens, and exits after `ms`. */
const dyingServer = (ms: number): string => {
  return `import fs from 'node:fs'
import http from 'node:http'
fs.writeFileSync('child.pid', String(process.pid))
const [host, port] = process.env.AWS_LAMBDA_HTTP_ENDPOINT.split(':')
http.createServer((q, s) => s.end()).listen(Number(port), host, () => setTimeout(() => process.exit(3), ${ms}))
`
}

const childPid = (): number => {
  return Number(fs.readFileSync(path.join(appPath, 'child.pid'), 'utf8'))
}

beforeAll(async () => {
  childPath = await buildEventChild(bundles.register(fs.mkdtempSync(path.join(os.tmpdir(), 'ik-event-child-'))))
}, 60_000)

beforeEach(() => {
  const root = fs.realpathSync(
    temp.register(makeMonorepo([{ name: 'mixy', packageName: 'mixy-api', web: true, withHandler: true }])),
  )

  appPath = path.join(root, 'apps', 'mixy', 'api')
})

afterEach(async () => {
  for (const run of started.splice(0)) await run.close().catch(() => {})
  temp.cleanup()
})

afterAll(() => {
  bundles.cleanup()
})

describe('mixedRun', () => {
  it('serves both backends on the configured port and leaves no process after close', async () => {
    const port = await getFreePort()
    const run = makeRun({ port })

    expect(await run.start()).toBe(port)
    expect(run.getRegisteredRoutes()).toContain('GET /api/v1/ping')

    const lambda = await fetch(`http://127.0.0.1:${port}/api/v1/ping`)

    expect(await lambda.json()).toMatchObject({ route: 'ping' })

    const web = await health(port)

    expect(web.buildId).toBe('v1')

    await run.close()

    expect(hasLiveProcess(web.pid)).toBe(false)
    expect(hasLiveProcess(web.grandchild)).toBe(false)
    expect(await canBind(port)).toBe(true)
  })

  it('rejects with the parse error before it spawns a child', async () => {
    fs.writeFileSync(path.join(appPath, 'serverless.yml'), 'functions: [\n')

    const createWebFunction = vi.fn((): BackendRunner => {
      return {
        start: vi.fn(() => {
          return Promise.reject(new Error('must not start'))
        }),
        close: () => {
          return Promise.resolve()
        },
        getRegisteredRoutes: () => {
          return []
        },
        routeOwner: 'web',
      }
    })

    await expect(makeRun({}, { createWebFunction }).start()).rejects.toThrow('serverless.yml')
    expect(createWebFunction.mock.results[0]!.value.start).not.toHaveBeenCalled()
  })

  it('rejects with the output of a child that exits at boot', async () => {
    writeServer("console.error('no database url')\nprocess.exit(1)\n")

    await expect(makeRun().start()).rejects.toThrow('no database url')
  })

  it('kills the child when a Lambda fails to load', async () => {
    fs.writeFileSync(path.join(appPath, 'dist', 'handler.js'), "throw new Error('bad import')\n")
    writeServer(dyingServer(60_000))

    await expect(makeRun().start()).rejects.toThrow('bad import')
    expect(hasLiveProcess(childPid())).toBe(false)
  })

  it('rejects, calls no crash hook and frees the port when the child dies while a Lambda loads', async () => {
    const port = await getFreePort()
    const onUnexpectedExit = vi.fn()
    const handler = path.join(appPath, 'dist', 'handler.js')

    fs.writeFileSync(handler, `await new Promise((r) => setTimeout(r, 1500))\n${fs.readFileSync(handler, 'utf8')}`)
    writeServer(dyingServer(300))

    await expect(makeRun({ port, onUnexpectedExit }).start()).rejects.toThrow(
      /Web Function exited \([^\n\r3\u2028\u2029]*3.*\)/,
    )

    expect(onUnexpectedExit).not.toHaveBeenCalled()
    expect(await canBind(port)).toBe(true)
  })

  it('reports a child that dies after the start, and answers 502 for it', async () => {
    const onUnexpectedExit = vi.fn()

    writeServer(dyingServer(700))

    const port = await makeRun({ onUnexpectedExit }).start()

    await vi.waitFor(
      () => {
        expect(onUnexpectedExit).toHaveBeenCalledOnce()
      },
      { timeout: 5000 },
    )

    expect((await fetch(`http://127.0.0.1:${port}/__health`)).status).toBe(502)
    expect((await fetch(`http://127.0.0.1:${port}/api/v1/ping`)).status).toBe(200)
  })

  it('close() while a Lambda loads kills the child and makes start() reject', async () => {
    const handler = path.join(appPath, 'dist', 'handler.js')

    fs.writeFileSync(handler, `await new Promise((r) => setTimeout(r, 1500))\n${fs.readFileSync(handler, 'utf8')}`)
    writeServer(dyingServer(60_000))

    const run = makeRun()

    const start = run.start().catch((error: unknown) => {
      return error
    })

    await vi.waitFor(
      () => {
        expect(fs.existsSync(path.join(appPath, 'child.pid'))).toBe(true)
      },
      { timeout: 5000 },
    )

    // The child listens within one poll of this; the handler import then holds the boot.
    await new Promise((resolve) => {
      setTimeout(resolve, 400)
    })

    await run.close()

    expect(hasLiveProcess(childPid())).toBe(false)
    expect(String(await start)).toContain('closed during boot')
  })

  it('does not wait for a Lambda import that never settles', async () => {
    const port = await getFreePort()

    fs.writeFileSync(
      path.join(appPath, 'dist', 'handler.js'),
      'setInterval(() => {}, 1000)\nawait new Promise(() => {})\n',
    )

    writeServer(dyingServer(300))

    await expect(makeRun({ port }).start()).rejects.toThrow('Web Function exited')

    writeServer(dyingServer(60_000))

    const run = makeRun({ port })

    const start = run.start().catch((error: unknown) => {
      return error
    })

    await vi.waitFor(
      () => {
        expect(hasLiveProcess(childPid())).toBe(true)
      },
      { timeout: 5000 },
    )

    await run.close()

    expect(String(await start)).toContain('closed during boot')
    expect(hasLiveProcess(childPid())).toBe(false)
  })

  it('kills the child even when the emulator close throws', async () => {
    writeServer(dyingServer(60_000))

    const emulator: BackendRunner = {
      start: () => {
        return Promise.resolve(1)
      },
      close: () => {
        return Promise.reject(new Error('close failed'))
      },
      getRegisteredRoutes: () => {
        return []
      },
      routeOwner: 'runner',
    }

    const run = makeRun(
      {},
      {
        createEmulator: () => {
          return emulator
        },
      },
    )

    await run.start()
    await expect(run.close()).rejects.toThrow('close failed')
    expect(hasLiveProcess(childPid())).toBe(false)
  })
})
