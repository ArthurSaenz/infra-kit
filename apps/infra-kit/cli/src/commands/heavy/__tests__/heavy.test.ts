import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { heavyBinPath } from 'src/lib/heavy-bin'
import { spawnForwardingSignals } from 'src/lib/spawn-forwarding-signals'

import { heavy } from '../heavy'

// Real spawn, observed: the wrapper keeps the real implementation and records each call.
vi.mock('src/lib/spawn-forwarding-signals', async (importOriginal) => {
  const actual = await importOriginal<typeof import('src/lib/spawn-forwarding-signals')>()

  return { spawnForwardingSignals: vi.fn(actual.spawnForwardingSignals) }
})

// CI makes the bin run the command at once with no slot and no log, so this suite never takes a slot
// of the real pool on 29100+ (a wrapped `test` script may already hold one).
const CI_ENV: NodeJS.ProcessEnv = { ...process.env, CI: '1' }

delete CI_ENV.IK_HEAVY_SLOT

const dirs: string[] = []

afterEach(() => {
  vi.mocked(spawnForwardingSignals).mockClear()
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

const probeFile = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'heavy-cmd-'))

  dirs.push(dir)

  return path.join(dir, 'probe.json')
}

describe('aC12: heavy handler', () => {
  it('spawns the bin of the package root with inherited stdio, no TTY, and returns the command exit code', async () => {
    const file = probeFile()

    const script = `require('node:fs').writeFileSync(${JSON.stringify(file)}, JSON.stringify({ tty: Boolean(process.stdin.isTTY), argv: process.argv.slice(1) })); process.exit(3)`

    await expect(heavy([process.execPath, '-e', script, 'extra'], { env: CI_ENV })).resolves.toEqual({ exitCode: 3 })

    const [file0, args, options] = vi.mocked(spawnForwardingSignals).mock.calls[0]!

    expect(file0).toBe(process.execPath)
    expect(args.slice(0, 2)).toEqual([heavyBinPath(), '--'])
    expect(options).toMatchObject({ stdio: 'inherit' })
    expect(heavyBinPath().split(path.sep)).not.toContain('dist')
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ tty: false, argv: ['extra'] })
  })

  it('exits 64 with the bin usage line when no command follows', async () => {
    await expect(heavy([], { env: CI_ENV })).resolves.toEqual({ exitCode: 64 })
  })

  it('exits 127 for a command that does not exist', async () => {
    await expect(heavy(['ik-heavy-no-such-command-xyz'], { env: CI_ENV })).resolves.toEqual({ exitCode: 127 })
  })
})
