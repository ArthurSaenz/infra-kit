import * as esbuild from 'esbuild'
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import https from 'node:https'
import { isBuiltin } from 'node:module'
import net from 'node:net'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import { daemonFiles } from 'src/lib/machine/daemon-files'
import { requestHealth } from 'src/lib/machine/health'
import type { DaemonHealth } from 'src/lib/machine/health'
import { ensureIdentity } from 'src/lib/machine/identity'
import type { MachineIdentity } from 'src/lib/machine/identity'
import { runCommand } from 'src/lib/run-command'

import packageJson from '../../../package.json' with { type: 'json' }
import { buildOptions, daemonBuildOptions } from '../../../scripts/build.js'

/** The real bundle, built fresh and run as launchd runs it — from a temporary home, without launchd. */
let home = ''
let bundle = ''
let identity: MachineIdentity
let metafile: esbuild.Metafile
const children: ChildProcess[] = []

const freePort = async (): Promise<number> => {
  const probe = net.createServer().listen(0, '127.0.0.1')

  await once(probe, 'listening')

  const { port } = probe.address() as AddressInfo

  probe.close()
  await once(probe, 'close')

  return port
}

const startDaemon = (port: number): ChildProcess => {
  const child = spawn(process.execPath, [bundle, `--port=${port}`], { env: {}, stdio: 'ignore' })

  children.push(child)

  return child
}

const waitForHealth = async (port: number): Promise<DaemonHealth> => {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      return await requestHealth({ identity, port, timeoutMs: 1000 })
    } catch {
      await new Promise((resolve) => {
        setTimeout(resolve, 100)
      })
    }
  }

  throw new Error('the daemon never answered')
}

const statusWithoutCertificate = (port: number): Promise<number | undefined> => {
  return new Promise((resolve, reject) => {
    https
      .get({ host: '127.0.0.1', port, path: '/v1/health', rejectUnauthorized: false, agent: false }, (response) => {
        response.resume()
        resolve(response.statusCode)
      })
      .on('error', reject)
  })
}

beforeAll(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'ik-daemon-'))

  const files = daemonFiles(home)

  const outdir = path.join(home, 'dist')

  ;({ metafile } = await esbuild.build({ ...daemonBuildOptions, outdir, metafile: true }))

  identity = await ensureIdentity(files.dir)
  bundle = files.bundle
  fs.copyFileSync(path.join(outdir, 'daemon.js'), bundle)
}, 60_000)

afterEach(() => {
  for (const child of children.splice(0)) child.kill('SIGKILL')
})

afterAll(() => {
  fs.rmSync(home, { recursive: true, force: true })
})

describe('the daemon bundle', () => {
  it('is one file that imports nothing but Node builtins, and is not an entry that shares chunks', () => {
    const outputs = Object.values(metafile.outputs)

    expect(outputs).toHaveLength(1)

    expect(
      outputs[0]!.imports.filter((entry) => {
        return !isBuiltin(entry.path)
      }),
    ).toEqual([])

    expect(
      (buildOptions.entryPoints as string[]).filter((entry) => {
        return entry.endsWith('/daemon.ts')
      }),
    ).toEqual([])
  })

  it('serves its health to this machine’s certificate only, and stops on SIGTERM', async () => {
    const port = await freePort()
    const child = startDaemon(port)
    const health = await waitForHealth(port)

    expect(health).toMatchObject({ version: packageJson.version, pid: child.pid })
    expect(await statusWithoutCertificate(port)).toBe(403)

    child.kill('SIGTERM')

    const [code] = (await once(child, 'exit')) as [number | null]

    expect(code).toBe(0)

    const events = fs
      .readFileSync(daemonFiles(home).log, 'utf8')
      .trim()
      .split('\n')
      .map((line) => {
        return (JSON.parse(line) as { event: string }).event
      })

    expect(events).toEqual(['started', 'refused', 'stopped'])
  })

  it('exits with the reason in its log when the port is taken', async () => {
    const holder = net.createServer().listen(0, '127.0.0.1')

    await once(holder, 'listening')

    try {
      const [code] = (await once(startDaemon((holder.address() as AddressInfo).port), 'exit')) as [number | null]

      expect(code).toBe(75)
      expect(fs.readFileSync(daemonFiles(home).log, 'utf8')).toMatch(/"event":"not started","error":"[^"]*EADDRINUSE/)
    } finally {
      holder.close()
    }
  })

  it('passes its self-check, and fails it without a certificate', async () => {
    const passed = await runCommand(process.execPath, [bundle, '--self-check'], { timeoutMs: 20_000, env: {} })

    expect(passed).toEqual({ status: 0, stdout: '', stderr: '' })

    const lonely = path.join(home, 'elsewhere', '.infra-kit', 'daemon', 'daemon.mjs')

    fs.mkdirSync(path.dirname(lonely), { recursive: true })
    fs.copyFileSync(bundle, lonely)

    const failed = await runCommand(process.execPath, [lonely, '--self-check'], { timeoutMs: 20_000, env: {} })

    expect(failed.status).toBe(1)
    expect(failed.stderr).toContain('no usable machine certificate')
  })
})
