import * as fs from 'node:fs'
import * as path from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import { createTempTracker, getFreePort, makeMonorepo } from './fixtures'
import type { AppSpec } from './fixtures'
import { Session, bundleSession, hasLiveProcess, waitFor } from './session/harness'
import type { DriverOptions } from './session/harness'

/**
 * @fileoverview
 * Whole `dev --watch` sessions in a real `node`: what a restart serves, and what is left when the session ends.
 */

const bundles = createTempTracker()
const temp = createTempTracker()
let outDir = ''
let session: Session | undefined
/** Every pid a test saw, so a failing assertion cannot leave a process behind. */
const pids = new Set<number>()

beforeAll(async () => {
  outDir = await bundleSession(bundles)
}, 60_000)

afterEach(async () => {
  await session?.stop()
  session = undefined

  for (const pid of pids) {
    if (hasLiveProcess(pid)) process.kill(pid, 'SIGKILL')
  }

  pids.clear()
  temp.cleanup()
})

afterAll(() => {
  bundles.cleanup()
})

const APP = 'mixy'

const sleep = (ms: number): Promise<void> => {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

interface Fixture {
  root: string
  api: string
  shared: string
}

/** One app that runs as `spec` says, beside the package `shared` it depends on. */
const makeFixture = (spec: Partial<AppSpec>): Fixture => {
  const root = fs.realpathSync(temp.register(makeMonorepo([{ name: APP, packageName: 'mixy-api', ...spec }])))
  const shared = path.join(root, 'packages', 'shared', 'dist')

  fs.mkdirSync(path.join(shared, 'db'), { recursive: true })
  fs.writeFileSync(path.join(root, 'packages', 'shared', 'package.json'), '{"name":"shared","type":"module"}')
  fs.writeFileSync(path.join(shared, 'index.js'), 'export {}\n')

  return { root, api: path.join(root, 'apps', APP, 'api'), shared }
}

const start = async ({ root }: Fixture, options: Partial<DriverOptions> = {}, bundleDir = outDir): Promise<Session> => {
  session = new Session(bundleDir, {
    root,
    logDir: path.join(root, 'logs', 'run'),
    closure: ['mixy-api', 'shared'],
    ...options,
  })

  await session.ready()

  return session
}

const PING = '/api/v1/ping'

/** A handler module whose `ping` answers `body`, an expression, after `setup` ran at module level. */
const writeHandler = (api: string, setup: string, body: string): void => {
  fs.writeFileSync(
    path.join(api, 'dist', 'handler.js'),
    `${setup}\nexport const ping = async (event) => ({ statusCode: 200, body: JSON.stringify(${body}) })\n`,
  )
}

/** A Web Function that answers every request with `body`, an expression, after `setup` ran at module level. */
const writeServer = (api: string, setup: string, body: string): void => {
  fs.writeFileSync(
    path.join(api, 'dist', 'controllers_server', 'server.js'),
    `import http from 'node:http'
${setup}
const [host, port] = process.env.AWS_LAMBDA_HTTP_ENDPOINT.split(':')
http.createServer(async (request, response) => {
  if (request.url === '/block') for (;;) {}
  response.end(JSON.stringify(${body}))
}).listen(Number(port), host)
`,
  )
}

const RUNTIMES = [
  ['event', { withHandler: true }, [PING]],
  ['web', { web: true, serverless: false }, ['/web']],
  ['mixed', { withHandler: true, web: true }, [PING, '/web']],
] as const

describe('a save', () => {
  it.each([RUNTIMES[0], RUNTIMES[2]])(
    'is served after one restart, wherever the changed module is: %s',
    async (_runtime, spec) => {
      const fixture = makeFixture(spec)
      const { api, shared } = fixture

      const save = {
        entry: (v: string) => {
          writeHandler(
            api,
            `import { service } from './services/service.js'
import { shared } from ${JSON.stringify(path.join(shared, 'index.js'))}
import cjs from ${JSON.stringify(path.join(shared, 'cjs.cjs'))}`,
            `{ entry: '${v}', service, shared, cjs: cjs.q }`,
          )
        },
        service: (v: string) => {
          fs.mkdirSync(path.join(api, 'dist', 'services'), { recursive: true })
          fs.writeFileSync(path.join(api, 'dist', 'services', 'service.js'), `export const service = '${v}'\n`)
        },
        shared: (v: string) => {
          fs.writeFileSync(path.join(shared, 'index.js'), `export const shared = '${v}'\n`)
        },
        // `require` caches by file name, so only a new process can read this one again.
        cjs: (v: string) => {
          fs.writeFileSync(path.join(shared, 'db', 'q.cjs'), `module.exports = '${v}'\n`)
        },
      }

      fs.writeFileSync(path.join(shared, 'cjs.cjs'), "module.exports = { q: require('./db/q.cjs') }\n")
      for (const write of Object.values(save)) write('v1')

      const running = await start(fixture)
      const expected = { entry: 'v1', service: 'v1', shared: 'v1', cjs: 'v1' }

      expect(await running.get(APP, PING)).toEqual(expected)

      for (const name of Object.keys(save) as Array<keyof typeof save>) {
        const summary = await running.restartAfter(() => {
          save[name]('v2')
        })

        expected[name] = 'v2'
        expect(summary).toMatch(/^✅ Restarted mixy:\d+ ● up$/)
        expect(await running.get(APP, PING), `after a save of ${name}`).toEqual(expected)
      }
    },
    90_000,
  )

  it('of tests only, or with the same bytes, keeps the process', async () => {
    const fixture = makeFixture({ withHandler: true })
    const { api, shared } = fixture

    writeHandler(api, '', '{ pid: process.pid }')

    const running = await start(fixture)
    const before = await running.get<{ pid: number }>(APP, PING)

    fs.mkdirSync(path.join(api, 'dist', '__tests__'))
    fs.writeFileSync(path.join(api, 'dist', '__tests__', 'a.test.js'), 'throw new Error()\n')
    await running.waitForLog(/nothing restarted/)

    // As turbo restores a cached build: a new file with the old bytes.
    const from = running.logs.length

    fs.rmSync(path.join(shared, 'index.js'))
    fs.writeFileSync(path.join(shared, 'index.js'), 'export {}\n')
    fs.writeFileSync(path.join(api, 'dist', 'copy'), fs.readFileSync(path.join(api, 'dist', 'handler.js')))
    fs.renameSync(path.join(api, 'dist', 'copy'), path.join(api, 'dist', 'handler.js'))
    await running.waitForLog(/nothing restarted/, from)

    expect(await running.get(APP, PING)).toEqual(before)
  }, 60_000)

  it('of a deleted file restarts exactly once', async () => {
    const fixture = makeFixture({ withHandler: true })
    const running = await start(fixture)

    fs.rmSync(path.join(fixture.shared, 'index.js'))
    await running.waitForLog(/✅ Restarted/)

    await sleep(2500)

    expect(
      running.logs.filter((line) => {
        return line.text.includes('Restarting ')
      }),
    ).toHaveLength(1)
  }, 60_000)

  it('is served even when the file went back to its old content before the watcher reported it', async () => {
    const fixture = makeFixture({ withHandler: true })
    const other = path.join(fixture.shared, 'other.js')
    const entry = path.join(fixture.shared, 'index.js')

    fs.writeFileSync(entry, "export const v = 'A'\n")
    fs.writeFileSync(other, 'export {}\n')
    writeHandler(fixture.api, `import { v } from ${JSON.stringify(entry)}`, '{ v }')

    const running = await start(fixture)

    // The event of the first write waits for the file to settle, and the way back lands before that.
    for (const gap of [450, 550, 650, 750, 850]) {
      const from = running.logs.length

      fs.writeFileSync(other, `export const gap = ${gap}\n`)
      await sleep(gap)
      fs.writeFileSync(entry, "export const v = 'B'\n")
      await running.waitForLog(/Restarted /, from)
      fs.writeFileSync(entry, "export const v = 'A'\n")
      await sleep(2500)

      expect(await running.get(APP, PING), `written ${gap} ms after the save`).toEqual({ v: 'A' })
    }
  }, 90_000)

  it('keeps a configured port over five restarts', async () => {
    const fixture = makeFixture({ withHandler: true })
    const port = await getFreePort()
    const running = await start(fixture, { env: { MIXY_PORT: String(port) } })

    expect(running.port(APP)).toBe(port)

    for (let version = 2; version < 7; version++) {
      await running.restartAfter(() => {
        writeHandler(fixture.api, '', `{ version: ${version} }`)
      })

      expect(running.port(APP)).toBe(port)
      expect(await running.get(APP, PING)).toEqual({ version })
    }
  }, 60_000)

  it('still restarts after an update replaced or removed the files of the CLI', async () => {
    const own = await bundleSession(temp)
    const fixture = makeFixture({ withHandler: true, web: true })
    const running = await start(fixture, {}, own)

    fs.writeFileSync(path.join(own, 'event-child.js'), 'process.exit(1)\n')

    await running.restartAfter(() => {
      writeHandler(fixture.api, '', "{ version: 'v2' }")
    })

    expect(await running.get(APP, PING)).toEqual({ version: 'v2' })

    for (const file of fs.readdirSync(own)) fs.rmSync(path.join(own, file))

    await running.restartAfter(() => {
      writeHandler(fixture.api, '', "{ version: 'v3' }")
    })

    expect(await running.get(APP, PING)).toEqual({ version: 'v3' })
  }, 60_000)
})

const GRANDCHILD = `import { spawn } from 'node:child_process'
const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })`

const PIDS = '{ pid: process.pid, grandchild: grandchild.pid }'

/** Start a session of one runtime whose every process spawned a child of its own; returns all their pids. */
const startWithGrandchildren = async (
  spec: Partial<AppSpec>,
  urls: readonly string[],
): Promise<{ running: Session; family: number[] }> => {
  const fixture = makeFixture(spec)

  if (spec.withHandler) {
    writeHandler(fixture.api, GRANDCHILD, `event.queryStringParameters?.block ? (() => { for (;;) {} })() : ${PIDS}`)
  }

  if (spec.web) writeServer(fixture.api, GRANDCHILD, PIDS)

  const running = await start(fixture)
  const family: number[] = []

  for (const url of urls) {
    const answer = await running.get<{ pid: number; grandchild: number }>(APP, url)

    family.push(answer.pid, answer.grandchild)
  }

  for (const pid of family) pids.add(pid)
  expect(new Set(family).size).toBe(urls.length * 2)

  return { running, family }
}

const expectGone = async (family: number[]): Promise<void> => {
  await waitFor(
    () => {
      return `the processes to go: ${family.filter(hasLiveProcess).join(', ')}`
    },
    () => {
      return family.some(hasLiveProcess) ? undefined : true
    },
    5000,
  )
}

describe('the end of a session leaves no process', () => {
  const ends: Array<[string, (running: Session) => void]> = [
    [
      'SIGINT',
      (running) => {
        running.signal('SIGINT')
      },
    ],
    [
      'SIGTERM',
      (running) => {
        running.signal('SIGTERM')
      },
    ],
    [
      'a second SIGINT',
      (running) => {
        running.signal('SIGINT')
        running.signal('SIGINT')
      },
    ],
    [
      'an exit without a teardown',
      (running) => {
        running.fatal()
      },
    ],
    [
      'SIGKILL',
      (running) => {
        running.signal('SIGKILL')
      },
    ],
  ]

  it.each(
    RUNTIMES.flatMap(([runtime, spec, urls]) => {
      return ends.map(([name, end]) => {
        return [runtime, name, spec, urls, end] as const
      })
    }),
  )(
    '%s: %s',
    async (_runtime, _name, spec, urls, end) => {
      const { running, family } = await startWithGrandchildren(spec, urls)

      end(running)
      await running.waitForExit()
      await expectGone(family)
    },
    60_000,
  )

  it.each(RUNTIMES)(
    '%s: SIGKILL while a request blocks its process',
    async (_runtime, spec, urls) => {
      const { running, family } = await startWithGrandchildren(spec, urls)
      const base = `http://127.0.0.1:${running.port(APP)}`

      for (const url of spec === RUNTIMES[1][1] ? ['/block'] : [`${PING}?block=1`]) {
        void fetch(base + url).catch(() => {})
      }

      await sleep(300)

      running.signal('SIGKILL')
      await running.waitForExit()
      await expectGone(family)
    },
    60_000,
  )
})

describe('the watch for a dead runner', () => {
  it.each([
    ['event', { withHandler: true }, PING],
    ['web', { web: true, serverless: false }, '/web'],
  ])(
    'leaves forks, cluster workers and worker threads of the app alone: %s',
    async (_runtime, spec: Partial<AppSpec>, url) => {
      const fixture = makeFixture(spec)
      const idle = path.join(fixture.api, 'dist', 'idle.js')

      fs.writeFileSync(idle, 'setInterval(() => {}, 1000)\n')

      const setup = `import { fork } from 'node:child_process'
import cluster from 'node:cluster'
import { Worker } from 'node:worker_threads'
const ended = []
const track = (name, child) => { child.on('exit', () => ended.push(name)); return child }
cluster.setupPrimary({ exec: ${JSON.stringify(idle)} })
const forks = [track('fork', fork(${JSON.stringify(idle)})), track('detached', fork(${JSON.stringify(idle)}, { detached: true })), track('cluster', cluster.fork()).process]
track('worker', new Worker(${JSON.stringify(idle)}))
const execArgv = [...process.execArgv]`

      const body = '{ ended, execArgv, pids: forks.map((child) => child.pid) }'

      if (spec.web) writeServer(fixture.api, setup, body)
      else writeHandler(fixture.api, setup, body)

      const running = await start(fixture)
      const first = await running.get<{ pids: number[] }>(APP, url)

      for (const pid of first.pids) pids.add(pid)

      // Longer than two polls of the watch.
      await sleep(1500)

      expect(await running.get(APP, url)).toEqual({ ended: [], execArgv: [], pids: first.pids })

      await running.stop()
      await expectGone(first.pids)
    },
    60_000,
  )
})

describe('what a session shows', () => {
  it('files a handler’s lines under its app at the level it chose, and a stray rejection as a fault', async () => {
    const fixture = makeFixture({ withHandler: true })

    writeHandler(
      fixture.api,
      "console.log('imported')",
      "(console.warn('careful'), console.error('broken'), Promise.reject(new Error('stray')), process.pid)",
    )

    const running = await start(fixture, { tty: true })
    const pid = await running.get<number>(APP, PING)

    await running.waitForLog(/unhandledRejection: stray/)

    const log = fs.readFileSync(path.join(fixture.root, 'logs', 'run', 'mixy-api.log'), 'utf8')

    expect(log).toMatch(/ INFO {2}mixy\/api imported\n/)
    expect(log).toMatch(/ WARN {2}mixy\/api careful\n/)
    expect(log).toMatch(/ ERROR mixy\/api broken\n/)
    expect(log).toMatch(/ ERROR mixy\/api ⚠️ {2}unhandledRejection: stray\n/)
    expect(log).toMatch(/ INFO {2}mixy\/api GET \/api\/v1\/ping 200 \d+ms\n/)
    // The app kept serving, and none of it reached the terminal.
    expect(await running.get(APP, PING)).toBe(pid)
    expect(running.output).toBe('')
  }, 60_000)

  it('prints a handler’s lines on its own stdout and stderr when it owns no terminal', async () => {
    const fixture = makeFixture({ withHandler: true })

    writeHandler(fixture.api, '', "(console.log('to stdout'), console.error('to stderr'), {})")

    const running = await start(fixture)

    await running.get(APP, PING)

    await waitFor(
      () => {
        return `the lines in ${running.output}`
      },
      () => {
        return running.output.includes('to stdout\n') && running.output.includes('to stderr\n') ? true : undefined
      },
    )

    expect(running.output, 'the runner’s messages leaked into it').not.toContain('"type":')
  }, 60_000)

  it('reports a handler that ends its process, and brings the app back on the next save', async () => {
    const fixture = makeFixture({ withHandler: true })

    writeHandler(fixture.api, '', 'process.exit(7)')

    const running = await start(fixture)

    await running.get(APP, PING).catch(() => {})
    await running.waitForLog(/❌ mixy exited \(.*code=7.*\) — save a file to restart it/)

    await running.restartAfter(() => {
      writeHandler(fixture.api, '', "{ version: 'back' }")
    })

    expect(await running.get(APP, PING)).toEqual({ version: 'back' })
  }, 60_000)

  it('stays up without --watch when its only app ends, so Ctrl-C still cleans up', async () => {
    const fixture = makeFixture({ withHandler: true })

    writeHandler(fixture.api, '', 'process.exit(7)')

    const running = await start(fixture, { watch: false })

    await running.get(APP, PING).catch(() => {})
    await running.waitForLog(/❌ mixy exited/)

    await sleep(1000)

    expect(running.running).toBe(true)
    await running.stop()
    expect(fs.existsSync(path.join(fixture.root, '.infra-kit', 'dev-context', 'mixy.json'))).toBe(false)
  }, 60_000)

  it.each([
    ['event', RUNTIMES[0][1], 'mixy (1): GET /api/v1/ping'],
    ['web', RUNTIMES[1][1], 'mixy (the Web Function owns its routes)'],
    ['mixed', RUNTIMES[2][1], 'mixy (1): GET /api/v1/ping (the Web Function owns the rest)'],
  ])(
    'lists the routes: %s',
    async (_runtime, spec, line) => {
      const running = await start(makeFixture(spec), { routes: true })

      expect(
        running.logs.map(({ text }) => {
          return text.trim()
        }),
      ).toContain(line)
    },
    60_000,
  )
})
