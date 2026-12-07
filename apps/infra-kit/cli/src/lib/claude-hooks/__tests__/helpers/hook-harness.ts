import * as esbuild from 'esbuild'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'

import { buildOptions } from '../../../../../scripts/build.js'
import type { RunResult } from './node-harness'

export const CLI_ROOT = resolve(import.meta.dirname, '../../../../..')
export const LAUNCHER_SOURCE = resolve(CLI_ROOT, 'resources/claude-hooks/ik-hook-launcher.mjs')

/** The PATH a launchd-started GUI session gets: no pnpm bin dir, so no `node` and no `ik-hook`. */
export const LAUNCHD_PATH = '/usr/bin:/bin:/usr/sbin:/sbin'

const TIMEOUT_DECLARATION = 'const SPAWN_TIMEOUT_MS = 10_000'

// The Node-loadable half lives in node-harness.ts, so the publish scripts can share it; the suites
// keep importing everything from here.
export { mapLimit, parseDeny, protocolLine, spawnAsync } from './node-harness'
export type { RunResult } from './node-harness'

const cleanups: string[] = []

export const tempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), `ik-hook-${prefix}-`))

  cleanups.push(dir)

  return dir
}

/** Call from `afterAll`. */
export const cleanupHarness = (): void => {
  for (const dir of cleanups.splice(0)) rmSync(dir, { force: true, recursive: true })
}

/**
 * A copy of the shipped launcher, optionally with a shorter spawn timeout. Patching a copy instead of
 * reading an env var keeps the shipped file free of any switch that could stretch or disable the
 * timeout (plan R8/AC10); the exact-match assert makes a renamed constant fail loudly here.
 */
export const copyLauncher = (options: { timeoutMs?: number } = {}): string => {
  const source = readFileSync(LAUNCHER_SOURCE, 'utf8')

  if (source.split(TIMEOUT_DECLARATION).length !== 2) {
    throw new Error(`launcher must declare "${TIMEOUT_DECLARATION}" exactly once — the timeout tests patch it`)
  }

  const patched =
    options.timeoutMs === undefined
      ? source
      : source.replace(TIMEOUT_DECLARATION, `const SPAWN_TIMEOUT_MS = ${options.timeoutMs}`)

  const path = join(tempDir('launcher'), 'ik-hook-launcher.mjs')

  writeFileSync(path, patched)

  return path
}

/**
 * A directory holding one executable `ik-hook` written as a `/bin/sh` script. The script drains stdin
 * first, as the real bin does: a fake that exits before the launcher has written the event makes
 * `spawnSync` report EPIPE under load, and the deny then names the pipe instead of the exit under test.
 */
export const fakeBinDir = (script: string, options: { mode?: number; drainStdin?: boolean } = {}): string => {
  const dir = tempDir('bin')
  const bin = join(dir, 'ik-hook')
  const drain = options.drainStdin === false ? '' : 'cat >/dev/null\n'

  writeFileSync(bin, `#!/bin/sh\n${drain}${script}\n`)
  chmodSync(bin, options.mode ?? 0o755)

  return dir
}

/** The `ik-hook` a pnpm shim provides: an executable that execs node on the built entry. */
export const shimBinDir = (entryPath: string): string => {
  return fakeBinDir(`exec "${process.execPath}" "${entryPath}" "$@"`, { drainStdin: false })
}

export const runLauncher = (
  launcherPath: string,
  lane: string,
  options: { input: string; path: string },
): RunResult => {
  const result = spawnSync(process.execPath, [launcherPath, lane], {
    input: options.input,
    encoding: 'utf8',
    env: { PATH: options.path, HOME: tmpdir() },
    timeout: 30_000,
  })

  return { status: result.status, signal: result.signal, stdout: result.stdout, stderr: result.stderr }
}

export const runIkHook = (
  entryPath: string,
  argv: readonly string[],
  options: { input?: string; env?: NodeJS.ProcessEnv } = {},
): RunResult => {
  const result = spawnSync(process.execPath, [entryPath, ...argv], {
    input: options.input ?? '',
    encoding: 'utf8',
    env: { PATH: dirname(process.execPath), HOME: tmpdir(), ...options.env },
    timeout: 30_000,
  })

  return { status: result.status, signal: result.signal, stdout: result.stdout, stderr: result.stderr }
}

/**
 * Builds only `src/entry/ik-hook.ts` from the REAL `buildOptions` (never a checked-out `dist/`, which
 * `qa` does not produce). Lands under `node_modules/.cache` so externals would still resolve. `plugins` lets a
 * test swap one module for a fixture in its own bundle, so the shipped entry needs no test switch.
 */
export const buildIkHook = async (
  options: { plugins?: esbuild.Plugin[] } = {},
): Promise<{ outDir: string; entryPath: string; metafile: esbuild.Metafile }> => {
  const cache = resolve(CLI_ROOT, 'node_modules', '.cache')

  mkdirSync(cache, { recursive: true })

  const outDir = mkdtempSync(join(cache, 'ik-hook-build-'))

  cleanups.push(outDir)

  const { metafile } = await esbuild.build({
    ...buildOptions,
    entryPoints: [resolve(CLI_ROOT, 'src/entry/ik-hook.ts')],
    outdir: outDir,
    metafile: true,
    plugins: options.plugins ?? [],
  })

  return { outDir, entryPath: join(outDir, 'ik-hook.js'), metafile }
}
