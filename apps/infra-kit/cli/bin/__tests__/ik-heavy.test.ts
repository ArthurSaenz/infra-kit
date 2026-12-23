import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { setTimeout as sleep } from 'node:timers/promises'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { resolveUserGlobalConfigPath } from 'src/lib/infra-kit-config/infra-kit-config'

import {
  BANNER_FIELD,
  BANNER_VERSION,
  MAX_SLOTS,
  PORT_BASE,
  SLOT_ENV,
  defaultSlotCount,
  readSlotCount,
  userConfigPath,
} from '../ik-heavy.mjs'
import type { Pool } from './helpers/pool'
import {
  cleanEnv,
  createPool,
  fixtureArgv,
  hasLiveProcess,
  maxConcurrentHolders,
  readLog,
  removePool,
  startWrapper,
  waitFor,
} from './helpers/pool'

const BIN = path.join(import.meta.dirname, '..', 'ik-heavy.mjs')
const PACKAGE_ROOT = path.join(import.meta.dirname, '..', '..')

let pool: Pool

beforeEach(async () => {
  pool = await createPool()
})

afterEach(() => {
  removePool(pool)
})

const startsOf = (mode?: string) => {
  return readLog(pool).filter((record) => {
    return record.event === 'start' && (mode === undefined || record.mode === mode)
  })
}

const readBanner = (port: number): Promise<string> => {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port })
    let data = ''

    socket.setEncoding('utf8')

    socket.on('data', (chunk: string) => {
      data += chunk
    })

    socket.on('end', () => {
      return resolve(data)
    })

    socket.on('error', reject)
  })
}

describe('frozen protocol', () => {
  it('pins the port base, slot cap, banner field and default slot count', () => {
    expect(PORT_BASE).toBe(29100)
    expect(MAX_SLOTS).toBe(64)
    expect(BANNER_FIELD).toBe('ikHeavy')
    expect(BANNER_VERSION).toBe(1)
    expect(SLOT_ENV).toBe('IK_HEAVY_SLOT')
    expect([1, 3, 4, 7, 8, 14, 16, 256, 1000].map(defaultSlotCount)).toEqual([1, 1, 1, 1, 2, 3, 4, 64, 64])
  })

  it('reads the same machine-level config file the CLI resolves', () => {
    expect(userConfigPath()).toBe(resolveUserGlobalConfigPath())
  })

  it('serves the banner a holder writes on connect', async () => {
    const holder = startWrapper(pool, 1, ['--', 'sleep', '30'])

    await waitFor(() => {
      return startsOf('slot').length === 1
    })

    const banner = JSON.parse(await readBanner(pool.portBase))

    expect(banner).toMatchObject({ [BANNER_FIELD]: BANNER_VERSION, slot: 0, pid: holder.pid, cmd: 'sleep 30' })
    expect(typeof banner.startedAt).toBe('number')
    process.kill(holder.pid, 'SIGTERM')
    expect(await holder.exited).toBe(143)
  })
})

describe('package wiring', () => {
  it('ships the bin with a node shebang and a per-file ts-check pragma', () => {
    const [shebang, pragma] = fs.readFileSync(BIN, 'utf8').split('\n')
    const pkg = JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf8'))

    expect(shebang).toBe('#!/usr/bin/env node')
    expect(pragma).toBe('// @ts-check')
    expect(pkg.bin['ik-heavy']).toBe('bin/ik-heavy.mjs')
    expect(pkg.files).toEqual(['dist', 'bin/ik-heavy.mjs'])
  })
})

describe('slot count', () => {
  it('uses the formula when the config has no heavySlots, and the value when it has one', () => {
    const file = path.join(pool.dir, 'infra-kit.json')
    const warnings: string[] = []

    const warn = (line: string) => {
      warnings.push(line)
    }

    expect(readSlotCount({ configPath: file, cores: 14, warn })).toBe(3)
    fs.writeFileSync(file, JSON.stringify({ heavySlots: 5 }))
    expect(readSlotCount({ configPath: file, cores: 14, warn })).toBe(5)
    expect(warnings).toEqual([])
  })

  it('falls back to the formula with one note for an invalid value or file', () => {
    const file = path.join(pool.dir, 'infra-kit.json')
    const warnings: string[] = []

    const warn = (line: string) => {
      warnings.push(line)
    }

    fs.writeFileSync(file, JSON.stringify({ heavySlots: 0 }))
    expect(readSlotCount({ configPath: file, cores: 14, warn })).toBe(3)
    fs.writeFileSync(file, '{ broken')
    expect(readSlotCount({ configPath: file, cores: 14, warn })).toBe(3)
    expect(warnings).toHaveLength(2)
  })
})

describe('test isolation', () => {
  it('strips the slot marker and CI from every spawn env', () => {
    const env = cleanEnv({ PATH: '/bin', [SLOT_ENV]: '29100:1', CI: 'true' })

    expect(env).toEqual({ PATH: '/bin' })
  })
})

describe('aC1 + AC2: at most N holders', () => {
  it('runs N commands at once and starts the next one when a slot frees', async () => {
    const wrappers = [1, 2, 3].map(() => {
      return startWrapper(pool, 2, ['--', 'sleep', '1'])
    })

    expect(
      await Promise.all(
        wrappers.map((wrapper) => {
          return wrapper.exited
        }),
      ),
    ).toEqual([0, 0, 0])

    const records = readLog(pool)

    const thirdStart = records.filter((record) => {
      return record.event === 'start'
    })[2]!

    expect(maxConcurrentHolders(records)).toBe(2)

    // The third holder bound only after an earlier holder logged its end and closed its slot.
    expect(records.indexOf(thirdStart)).toBeGreaterThan(
      records.findIndex((record) => {
        return record.event === 'end'
      }),
    )

    expect(thirdStart.waitedMs).toBeGreaterThan(500)

    expect(
      wrappers.filter((wrapper) => {
        return wrapper.stderr().includes('all 2 slots busy, waiting')
      }),
    ).toHaveLength(1)
  })

  it('never lets more than N children overlap (8 wrappers, N=2)', async () => {
    const trace = path.join(pool.dir, 'trace.txt')
    const script = 'echo enter >> "$0"; sleep 0.4; echo exit >> "$0"'

    const wrappers = Array.from({ length: 8 }, () => {
      return startWrapper(pool, 2, ['--', 'sh', '-c', script, trace])
    })

    for (const wrapper of wrappers) expect(await wrapper.exited).toBe(0)
    const lines = fs.readFileSync(trace, 'utf8').split('\n').filter(Boolean)
    let open = 0
    let peak = 0

    for (const line of lines) {
      open += line === 'enter' ? 1 : -1
      peak = Math.max(peak, open)
    }

    expect(lines).toHaveLength(16)
    expect(peak).toBe(2)
  })
})

describe('aC4: nested calls', () => {
  it('runs a wrapper under its holder at once through the env marker', async () => {
    const holder = startWrapper(pool, 1, ['--', process.execPath, ...fixtureArgv(pool, 1, ['--', 'true'])])

    expect(await holder.exited).toBe(0)
    expect(startsOf('slot')).toHaveLength(1)
    expect(startsOf('nested')).toEqual([expect.objectContaining({ port: pool.portBase, slot: null })])
  })

  it('runs at once when the marker is gone but an ancestor holds the slot', async () => {
    const inner = [process.execPath, ...fixtureArgv(pool, 1, ['--', 'true'])]
    const holder = startWrapper(pool, 1, ['--', 'env', '-u', SLOT_ENV, ...inner])

    expect(await holder.exited).toBe(0)
    expect(startsOf('nested-ancestor')).toEqual([expect.objectContaining({ port: pool.portBase })])
  })

  it('queues when the marker names a holder that is not an ancestor', async () => {
    const holder = startWrapper(pool, 1, ['--', 'sleep', '2'])

    await waitFor(() => {
      return startsOf('slot').length === 1
    })

    const sibling = startWrapper(pool, 1, ['--', 'true'], { env: { [SLOT_ENV]: `${pool.portBase}:${holder.pid}` } })
    const bogus = startWrapper(pool, 1, ['--', 'true'], { env: { [SLOT_ENV]: `${pool.portBase}:1` } })

    await waitFor(() => {
      return sibling.stderr().includes('waiting') && bogus.stderr().includes('waiting')
    })

    expect(startsOf()).toHaveLength(1)
    expect(await Promise.all([holder.exited, sibling.exited, bogus.exited])).toEqual([0, 0, 0])
    expect(startsOf('slot')).toHaveLength(3)
    expect(maxConcurrentHolders(readLog(pool))).toBe(1)
  })
})

describe('aC5: exit codes and signals', () => {
  it.each([
    [['true'], 0],
    [['sh', '-c', 'exit 3'], 3],
    [['ik-heavy-no-such-command'], 127],
  ])('passes the exit code of %j through', async (command, code) => {
    const wrapper = startWrapper(pool, 1, ['--', ...command])

    expect(await wrapper.exited).toBe(code)
  })

  it.each([
    ['SIGINT', 130],
    ['SIGTERM', 143],
    ['SIGHUP', 129],
  ] as const)('forwards %s to the tree and exits %i', async (signal, code) => {
    const trace = path.join(pool.dir, 'trace.txt')
    const pidFile = path.join(pool.dir, 'sleep.pid')
    // The trap proves the signal reached the command; `sleep` in the background proves the whole tree.
    // A non-interactive sh starts `&` jobs with SIGINT ignored, so the trap stops `sleep` itself.
    const script = `trap 'echo got >> "$0"; kill $job; exit 0' INT TERM HUP; sleep 30 & job=$!; echo $job > "$1"; wait`
    const wrapper = startWrapper(pool, 1, ['--', 'sh', '-c', script, trace, pidFile])

    await waitFor(() => {
      return fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').trim() !== ''
    })

    const sleepPid = Number(fs.readFileSync(pidFile, 'utf8'))
    const sentAt = Date.now()

    process.kill(wrapper.pid, signal)

    expect(await wrapper.exited).toBe(code)
    // Forwarded after the 1 s delay, well before the SIGKILL at 6 s.
    expect(Date.now() - sentAt).toBeLessThan(5000)
    expect(fs.readFileSync(trace, 'utf8')).toBe('got\n')
    expect(hasLiveProcess(sleepPid)).toBe(false)
  })

  it('holds the slot until a re-parented grandchild that ignores SIGINT is gone', async () => {
    const pidFile = path.join(pool.dir, 'grandchild.pid')
    // `sh -c` dies on the group SIGINT at once; the grandchild ignores SIGINT and re-parents to pid 1.
    const grandchild = `trap "" INT; echo $$ > "$0"; exec sleep 30`
    const script = `sh -c '${grandchild}' "$0" & wait`
    const wrapper = startWrapper(pool, 1, ['--', 'sh', '-c', script, pidFile], { detached: true })

    await waitFor(() => {
      return fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').trim() !== ''
    })

    const grandchildPid = Number(fs.readFileSync(pidFile, 'utf8'))

    process.kill(-wrapper.pid, 'SIGINT')
    await sleep(2000)

    expect(hasLiveProcess(grandchildPid)).toBe(true)
    expect(JSON.parse(await readBanner(pool.portBase))).toMatchObject({ pid: wrapper.pid })
    expect(await wrapper.exited).toBe(130)
    expect(hasLiveProcess(grandchildPid)).toBe(false)
  })

  it('holds the slot when the child dies of a signal the wrapper never receives', async () => {
    const pidFile = path.join(pool.dir, 'grandchild.pid')
    const childPidFile = path.join(pool.dir, 'child.pid')
    // Ignores every signal the wrapper may forward, so only the SIGKILL ends it.
    const grandchild = `trap "" INT TERM HUP; echo $$ > "$0"; exec sleep 30`
    const script = `echo $$ > "$1"; sh -c '${grandchild}' "$0" & wait`
    const wrapper = startWrapper(pool, 1, ['--', 'sh', '-c', script, pidFile, childPidFile], { detached: true })

    await waitFor(() => {
      return [pidFile, childPidFile].every((file) => {
        return fs.existsSync(file) && fs.readFileSync(file, 'utf8').trim() !== ''
      })
    })

    const grandchildPid = Number(fs.readFileSync(pidFile, 'utf8'))

    // Only `sh` gets the signal: the child's `exit` event is the sole path, the losing order of a
    // group signal under load, forced without load.
    process.kill(Number(fs.readFileSync(childPidFile, 'utf8')), 'SIGINT')
    await sleep(2000)

    expect(hasLiveProcess(grandchildPid)).toBe(true)
    expect(JSON.parse(await readBanner(pool.portBase))).toMatchObject({ pid: wrapper.pid })
    // The child's own report passes through: macOS sh exits 129 on SIGINT, a shell killed outright gives 130.
    expect([129, 130]).toContain(await wrapper.exited)
    expect(hasLiveProcess(grandchildPid)).toBe(false)
  })

  it('releases at once on an ordinary exit and leaves a background process it started alone', async () => {
    const pidFile = path.join(pool.dir, 'background.pid')
    const script = `sleep 30 >/dev/null 2>&1 & echo $! > "$0"; exit 0`
    const wrapper = startWrapper(pool, 1, ['--', 'sh', '-c', script, pidFile], { detached: true })

    try {
      expect(await wrapper.exited).toBe(0)
      const background = Number(fs.readFileSync(pidFile, 'utf8'))

      const end = readLog(pool).find((record) => {
        return record.event === 'end'
      })!

      expect(hasLiveProcess(background)).toBe(true)
      // No forward delay and no sweep: the slot is released as soon as the command returns.
      expect(end.exit).toBe(0)
      expect(end.ranMs).toBeLessThan(1000)
    } finally {
      try {
        process.kill(-wrapper.pid, 'SIGKILL')
      } catch {
        // The group is already gone.
      }
    }
  })
})

describe('refusals and bypasses', () => {
  it('exits 70 with one line naming the code when the listen fails for another reason than EADDRINUSE', async () => {
    // A port above 65535 makes `listen` fail with ERR_SOCKET_BAD_PORT: a real non-EADDRINUSE error.
    const badPool = { ...pool, portBase: 70_000 }
    const wrapper = startWrapper(badPool, 1, ['--', 'true'])

    expect(await wrapper.exited).toBe(70)

    expect(wrapper.stderr().trim().split('\n')).toEqual([
      expect.stringMatching(/ERR_SOCKET_BAD_PORT.*allowLocalBinding/),
    ])

    expect(readLog(pool)).toEqual([])
  })

  it('runs at once with no slot and no log record when CI is set', async () => {
    const holder = startWrapper(pool, 1, ['--', 'sleep', '30'])

    await waitFor(() => {
      return startsOf('slot').length === 1
    })

    const ciRun = execFileSync(process.execPath, fixtureArgv(pool, 1, ['--', 'sh', '-c', 'echo "[$IK_HEAVY_SLOT]"']), {
      env: { ...cleanEnv(process.env), CI: 'true' },
      encoding: 'utf8',
      timeout: 10_000,
    })

    expect(ciRun).toBe('[]\n')
    expect(readLog(pool)).toHaveLength(1)
    process.kill(holder.pid, 'SIGTERM')
    expect(await holder.exited).toBe(143)
  })

  it('exits 64 with usage when no command follows --', async () => {
    const wrapper = startWrapper(pool, 1, ['true'])

    expect(await wrapper.exited).toBe(64)
    expect(wrapper.stderr()).toContain('usage: ik-heavy --')
  })
})

describe('slot log', () => {
  it('rotates at 1 MB and keeps four generations', async () => {
    const file = path.join(pool.logDir, 'slots.jsonl')

    fs.mkdirSync(pool.logDir, { recursive: true })
    for (const generation of [1, 2, 3, 4]) fs.writeFileSync(`${file}.${generation}`, `gen${generation}\n`)
    fs.writeFileSync(file, 'x'.repeat(1024 * 1024))

    expect(await startWrapper(pool, 1, ['--', 'true']).exited).toBe(0)
    expect(fs.readFileSync(`${file}.1`, 'utf8')).toHaveLength(1024 * 1024)
    expect(fs.readFileSync(`${file}.4`, 'utf8')).toBe('gen3\n')
    expect(fs.existsSync(`${file}.5`)).toBe(false)

    expect(
      readLog(pool).map((record) => {
        return record.event
      }),
    ).toEqual(['start', 'end'])
  })
})

describe('home-relative paths', () => {
  it('derives the config path from the home dir', () => {
    expect(userConfigPath('/h')).toBe(path.join('/h', '.infra-kit', 'infra-kit.json'))
    expect(userConfigPath()).toBe(path.join(os.homedir(), '.infra-kit', 'infra-kit.json'))
  })
})
