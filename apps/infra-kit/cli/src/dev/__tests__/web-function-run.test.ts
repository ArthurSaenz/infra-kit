import { spawn as nodeSpawn } from 'node:child_process'
import type { ChildProcess, SpawnOptions } from 'node:child_process'
import { EventEmitter } from 'node:events'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import process from 'node:process'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { defaultHealthProbe } from 'src/dev/health-probe'
import { parentWatchArgs } from 'src/dev/parent-watch'
import type { LogLevel } from 'src/dev/render'
import { WebFunctionRun } from 'src/dev/web-function-run'
import type { WebFunctionRunDeps, WebFunctionRunOptions } from 'src/dev/web-function-run'

import { createTempTracker, writeWebFunction } from './fixtures'

const temp = createTempTracker()

afterEach(() => {
  temp.cleanup()
  vi.restoreAllMocks()
})

/** A spawned child the test drives by hand: it writes output, starts listening, or exits on command. */
class FakeChild extends EventEmitter {
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly pid = 4242
  exited = false

  exit(code: number | null): void {
    if (this.exited) return
    this.exited = true
    this.stdout.end()
    this.stderr.end()
    this.emit('exit', code, null)
    this.emit('close', code, null)
  }
}

interface SpawnCall {
  command: string
  args: string[]
  options: SpawnOptions
  child: FakeChild
}

interface Harness {
  run: WebFunctionRun
  spawns: SpawnCall[]
  lines: Array<{ service: string; text: string; level: LogLevel | undefined }>
  kills: number
  /** The `onUnexpectedExit` the runner handed to `supervise`, per spawn. */
  superviseExits: Array<((detail: string) => void) | undefined>
  hookExits: string[]
  freePortCalls: number
}

const makeWebApp = (): string => {
  const appPath = temp.register(fs.mkdtempSync(path.join(os.tmpdir(), 'ik-web-run-')))

  fs.writeFileSync(path.join(appPath, 'package.json'), JSON.stringify({ name: 'weby-api', type: 'module' }))
  writeWebFunction(appPath)

  return appPath
}

/**
 * Build a runner over fakes. `onSpawn` decides what each child does; a port "listens" once `listen(port)`
 * is called from it, which the fake `hasListener` reports.
 */
const harness = (
  onSpawn: (child: FakeChild, index: number, listen: (port: number) => void) => void,
  options: Partial<WebFunctionRunOptions> = {},
  deps: WebFunctionRunDeps = {},
): Harness => {
  const listening = new Set<number>()
  const freePorts = [5101, 5102, 5103]

  const h: Harness = {
    run: undefined as unknown as WebFunctionRun,
    spawns: [],
    lines: [],
    kills: 0,
    superviseExits: [],
    hookExits: [],
    freePortCalls: 0,
  }

  h.run = new WebFunctionRun(
    {
      appPath: makeWebApp(),
      tag: 'weby/api',
      port: undefined,
      sink: {
        write: (service, text, meta = {}) => {
          h.lines.push({ service, text, level: meta.level })
        },
      },
      onUnexpectedExit: (detail) => {
        h.hookExits.push(detail)
      },
      ...options,
    },
    {
      spawn: (command, args, spawnOptions) => {
        const child = new FakeChild()

        h.spawns.push({ command, args, options: spawnOptions, child })

        setImmediate(() => {
          onSpawn(child, h.spawns.length - 1, (port) => {
            listening.add(port)
          })
        })

        return child as unknown as ChildProcess
      },
      pickFreePort: () => {
        h.freePortCalls += 1

        return Promise.resolve(freePorts.shift()!)
      },
      supervise: (child, _grace, onUnexpectedExit) => {
        h.superviseExits.push(onUnexpectedExit)

        return {
          kill: () => {
            h.kills += 1

            ;(child as unknown as FakeChild).exit(null)

            return Promise.resolve()
          },
        }
      },
      hasListener: (port) => {
        return Promise.resolve(listening.has(port))
      },
      ...deps,
    },
  )

  return h
}

const endpointOf = (call: SpawnCall): string | undefined => {
  return (call.options.env as NodeJS.ProcessEnv).AWS_LAMBDA_HTTP_ENDPOINT
}

describe('webFunctionRun — spawn contract', () => {
  it('spawns node on dist/controllers_server/server.js, detached, with AWS_LAMBDA_HTTP_ENDPOINT on a free port', async () => {
    const h = harness((_child, index, listen) => {
      listen(Number(endpointOf(h.spawns[index]!)!.split(':')[1]))
    })

    const port = await h.run.start()

    expect(port).toBe(5101)
    expect(h.spawns).toHaveLength(1)

    const [call] = h.spawns

    expect(call!.command).toBe(process.execPath)

    const entry = call!.args.at(-1)!

    expect(call!.args.slice(0, -1)).toEqual(parentWatchArgs(process.pid))
    expect(entry).toMatch(/[/\\]dist[/\\]controllers_server[/\\]server\.js$/)
    expect(path.isAbsolute(entry)).toBe(true)
    expect(call!.options.detached).toBe(true)
    expect(call!.options.stdio).toEqual(['ignore', 'pipe', 'pipe'])
    expect(call!.options.cwd).toBe(path.dirname(path.dirname(path.dirname(entry))))
    expect(endpointOf(call!)).toBe('127.0.0.1:5101')
    expect(h.run.routeOwner).toBe('web')
    expect(h.run.getRegisteredRoutes()).toEqual([])
  })

  it('uses the explicit port and never asks for a free one', async () => {
    const h = harness(
      (_child, _index, listen) => {
        listen(4321)
      },
      { port: 4321 },
    )

    expect(await h.run.start()).toBe(4321)
    expect(h.freePortCalls).toBe(0)
    expect(endpointOf(h.spawns[0]!)).toBe('127.0.0.1:4321')
  })

  it('refuses with the build hint when the dist entry is missing', async () => {
    const run = new WebFunctionRun({
      appPath: temp.register(fs.mkdtempSync(path.join(os.tmpdir(), 'ik-web-run-'))),
      tag: 'weby/api',
      port: undefined,
      sink: { write: () => {} },
    })

    await expect(run.start()).rejects.toThrow('run the package build; expected `dist/controllers_server/server.js`')
  })
})

describe('webFunctionRun — boot failures', () => {
  it('retries once on a fresh port when the child exits with EADDRINUSE before it listens', async () => {
    const h = harness((child, index, listen) => {
      if (index === 0) {
        child.stderr.write('Error: listen EADDRINUSE: address already in use 127.0.0.1:5101\n')

        setImmediate(() => {
          child.exit(1)
        })

        return
      }
      listen(5102)
    })

    expect(await h.run.start()).toBe(5102)

    expect(
      h.spawns.map((s) => {
        return endpointOf(s)
      }),
    ).toEqual(['127.0.0.1:5101', '127.0.0.1:5102'])
  })

  it('does NOT retry an exit with any other output (exit 1 after a DB error) and rejects with code and output', async () => {
    const h = harness((child) => {
      child.stdout.write(`${JSON.stringify({ level: 'ERROR', message: 'connect ECONNREFUSED db:5432' })}\n`)

      setImmediate(() => {
        child.exit(1)
      })
    })

    const error = await h.run.start().catch((e: unknown) => {
      return e as Error
    })

    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toContain('code 1')
    expect((error as Error).message).toContain('ECONNREFUSED db:5432')
    expect(h.spawns).toHaveLength(1)
    // A boot-time exit is the rejection, not a crash report.
    expect(h.hookExits).toEqual([])
  })

  it('does NOT retry EADDRINUSE on an explicit port', async () => {
    const h = harness(
      (child) => {
        child.stderr.write('Error: listen EADDRINUSE: address already in use\n')

        setImmediate(() => {
          child.exit(1)
        })
      },
      { port: 4321 },
    )

    await expect(h.run.start()).rejects.toThrow('EADDRINUSE')
    expect(h.spawns).toHaveLength(1)
  })

  it('keeps only the last 20 output lines in the error', async () => {
    const h = harness((child) => {
      for (const n of Array.from({ length: 25 }, (_, i) => {
        return i + 1
      })) {
        child.stdout.write(`line-${String(n).padStart(2, '0')}\n`)
      }

      setImmediate(() => {
        child.exit(1)
      })
    })

    const message = await h.run.start().catch((e: unknown) => {
      return (e as Error).message
    })

    expect(message).toContain('line-06')
    expect(message).toContain('line-25')
    expect(message).not.toContain('line-05')
  })

  it('rejects on timeout when the child never listens, and kills it', async () => {
    const h = harness(
      (child) => {
        child.stdout.write('still booting\n')
      },
      {},
      { bootTimeoutMs: 300 },
    )

    await expect(h.run.start()).rejects.toThrow(/did not accept TCP on :5101 within 300ms[\s\S]*still booting/)
    expect(h.kills).toBe(1)
  })
})

describe('webFunctionRun — output', () => {
  it('files whole lines by declared level: Powertools ERROR → error, WARN → warn, plain → info, stderr → error', async () => {
    const stdoutWrite = vi.spyOn(process.stdout, 'write')

    const h = harness((child, _index, listen) => {
      child.stdout.write(`${JSON.stringify({ level: 'ERROR', message: 'boom' })}\n`)
      child.stdout.write(`${JSON.stringify({ level: 'CRITICAL', message: 'worse' })}\n`)
      child.stdout.write(`${JSON.stringify({ level: 'WARN', message: 'careful' })}\n`)
      child.stdout.write(`${JSON.stringify({ level: 'INFO', message: 'fine' })}\n`)
      child.stdout.write('plain ERROR text\n')
      // One line split across two chunks arrives as ONE line.
      child.stdout.write('hel')
      child.stdout.write('lo\n')
      child.stderr.write('stack trace\n')
      listen(5101)
    })

    await h.run.start()

    await new Promise((r) => {
      setImmediate(r)
    })

    const levels = Object.fromEntries(
      h.lines.map((l) => {
        return [l.text, l.level]
      }),
    )

    expect(levels[JSON.stringify({ level: 'ERROR', message: 'boom' })]).toBe('error')
    expect(levels[JSON.stringify({ level: 'CRITICAL', message: 'worse' })]).toBe('error')
    expect(levels[JSON.stringify({ level: 'WARN', message: 'careful' })]).toBe('warn')
    expect(levels[JSON.stringify({ level: 'INFO', message: 'fine' })]).toBe('info')
    expect(levels['plain ERROR text']).toBe('info')
    expect(levels.hello).toBe('info')
    expect(levels['stack trace']).toBe('error')

    expect(
      h.lines.every((l) => {
        return l.service === 'weby/api'
      }),
    ).toBe(true)

    const written = stdoutWrite.mock.calls.map((c) => {
      return String(c[0])
    })

    expect(
      written.some((w) => {
        return w.includes('boom') || w.includes('stack trace')
      }),
    ).toBe(false)
  })
})

describe('webFunctionRun — unexpected exit', () => {
  it('reports a crash after it served, but not an exit caused by close()', async () => {
    const h = harness((_child, _index, listen) => {
      listen(5101)
    })

    await h.run.start()
    h.superviseExits[0]?.('exited unexpectedly (code=1, signal=null)')
    expect(h.hookExits).toEqual(['exited unexpectedly (code=1, signal=null)'])

    await h.run.close()
    expect(h.kills).toBe(1)
    h.superviseExits[0]?.('exited unexpectedly (code=null, signal=SIGTERM)')
    expect(h.hookExits).toHaveLength(1)
  })
})

/** Is `pid` still a live process? `kill(pid, 0)` throws ESRCH once it is gone. */
const hasLiveProcess = (pid: number): boolean => {
  try {
    process.kill(pid, 0)

    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

/** Poll until every pid answers ESRCH, or `ms` passes. */
const allGoneWithin = async (pids: number[], ms: number): Promise<boolean> => {
  const deadline = Date.now() + ms

  while (
    pids.some((pid) => {
      return hasLiveProcess(pid)
    })
  ) {
    if (Date.now() >= deadline) return false

    await new Promise((r) => {
      setTimeout(r, 50)
    })
  }

  return true
}

describe('webFunctionRun — real process tree', () => {
  it('serves /__health, and close() leaves neither the child nor its grandchild alive', async () => {
    const pids: number[] = []

    const run = new WebFunctionRun(
      { appPath: makeWebApp(), tag: 'weby/api', port: undefined, sink: { write: () => {} } },
      {
        spawn: (command, args, options) => {
          const child = nodeSpawn(command, args, options)

          if (child.pid !== undefined) pids.push(child.pid)

          return child
        },
      },
    )

    try {
      const port = await run.start()

      expect(await defaultHealthProbe({ tag: 'weby/api', port, kind: 'api' })).toBe('ok')

      const health = (await (await fetch(`http://127.0.0.1:${port}/__health`)).json()) as {
        buildId: string
        grandchild: number
      }

      expect(health.buildId).toBe('v1')
      pids.push(health.grandchild)
      expect(pids).toHaveLength(2)

      await run.close()

      // The grandchild is reparented to launchd/init when the child dies, and is reaped there, a moment later.
      expect(await allGoneWithin(pids, 2000)).toBe(true)
    } finally {
      await run.close()
      for (const pid of pids) {
        if (hasLiveProcess(pid)) process.kill(pid, 'SIGKILL')
      }
    }
  }, 20000)
})

describe('webFunctionRun — a child killed from outside', () => {
  it('reaps the grandchild left in its group and reports the crash once', async () => {
    const pids: number[] = []
    const exits: string[] = []

    const run = new WebFunctionRun(
      {
        appPath: makeWebApp(),
        tag: 'weby/api',
        port: undefined,
        sink: { write: () => {} },
        onUnexpectedExit: (detail) => {
          exits.push(detail)
        },
      },
      {
        spawn: (command, args, options) => {
          const child = nodeSpawn(command, args, options)

          if (child.pid !== undefined) pids.push(child.pid)

          return child
        },
      },
    )

    try {
      const port = await run.start()
      const health = (await (await fetch(`http://127.0.0.1:${port}/__health`)).json()) as { grandchild: number }

      pids.push(health.grandchild)

      // The supervisor records group members on a 1 s sampler; let it see the grandchild before the crash.
      await new Promise((r) => {
        setTimeout(r, 1500)
      })

      process.kill(pids[0]!, 'SIGKILL')

      expect(await allGoneWithin(pids, 3000)).toBe(true)
      expect(exits).toHaveLength(1)
      expect(exits[0]).toContain('signal=SIGKILL')
    } finally {
      await run.close()
      for (const pid of pids) {
        if (hasLiveProcess(pid)) process.kill(pid, 'SIGKILL')
      }
    }
  }, 20000)
})

describe('webFunctionRun — close() during boot', () => {
  /** A promise the test settles by hand. */
  const deferred = <T>(): { promise: Promise<T>; resolve: (value: T) => void } => {
    let resolve!: (value: T) => void

    const promise = new Promise<T>((r) => {
      resolve = r
    })

    return { promise, resolve }
  }

  it('stops after the free-port pick and spawns nothing', async () => {
    const pick = deferred<number>()

    const h = harness(
      () => {},
      {},
      {
        pickFreePort: () => {
          return pick.promise
        },
      },
    )

    const starting = h.run.start()
    const closing = h.run.close()

    pick.resolve(5101)

    await expect(starting).rejects.toThrow('closed during boot')
    await closing
    expect(h.spawns).toHaveLength(0)
  })

  it('stops after the port pre-check and spawns nothing', async () => {
    const probe = deferred<boolean>()

    const h = harness(
      () => {},
      {},
      {
        hasListener: () => {
          return probe.promise
        },
      },
    )

    const starting = h.run.start()

    await new Promise((r) => {
      setImmediate(r)
    })

    const closing = h.run.close()

    probe.resolve(false)

    await expect(starting).rejects.toThrow('closed during boot')
    await closing
    expect(h.spawns).toHaveLength(0)
  })

  it('kills a spawned child that has not listened yet', async () => {
    const h = harness(() => {})
    const starting = h.run.start()

    await vi.waitFor(() => {
      expect(h.spawns).toHaveLength(1)
    })

    await h.run.close()

    await expect(starting).rejects.toThrow('closed during boot')
    expect(h.kills).toBe(1)
    expect(h.spawns[0]!.child.exited).toBe(true)
  })

  it('kills a child whose port opens just as close() lands', async () => {
    let calls = 0
    let closing: Promise<void> | undefined

    const h = harness(
      () => {},
      {},
      {
        hasListener: () => {
          calls += 1
          // Call 1 is the pre-spawn check; call 2 is the first listen poll, which close() races.
          if (calls === 2) closing = h.run.close()

          return Promise.resolve(calls >= 2)
        },
      },
    )

    await expect(h.run.start()).rejects.toThrow('closed during boot')
    await closing
    expect(h.kills).toBe(1)
    expect(h.spawns[0]!.child.exited).toBe(true)
    expect(h.hookExits).toEqual([])
  })

  it('real process: a server that never listens is gone after close()', async () => {
    const appPath = makeWebApp()
    const pids: number[] = []

    fs.writeFileSync(path.join(appPath, 'dist', 'controllers_server', 'server.js'), 'setInterval(() => {}, 1000)\n')

    const run = new WebFunctionRun(
      { appPath, tag: 'weby/api', port: undefined, sink: { write: () => {} } },
      {
        spawn: (command, args, options) => {
          const child = nodeSpawn(command, args, options)

          if (child.pid !== undefined) pids.push(child.pid)

          return child
        },
      },
    )

    try {
      const starting = run.start()

      await new Promise((r) => {
        setTimeout(r, 200)
      })

      await run.close()

      await expect(starting).rejects.toThrow('closed during boot')
      expect(pids).toHaveLength(1)
      expect(await allGoneWithin(pids, 2000)).toBe(true)
    } finally {
      for (const pid of pids) {
        if (hasLiveProcess(pid)) process.kill(pid, 'SIGKILL')
      }
    }
  }, 20000)
})
