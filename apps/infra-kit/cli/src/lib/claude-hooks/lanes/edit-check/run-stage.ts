import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'

export interface StageRun {
  missing: boolean
  timedOut: boolean
  spawnFailed: boolean
  status: number | null
  stdout: string
  stderr: string
}

const MISSING: StageRun = { missing: true, timedOut: false, spawnFailed: false, status: null, stdout: '', stderr: '' }

/** The nearest `node_modules/.bin/<tool>` at or above `startDir`, or `null`. */
export const resolveBin = (startDir: string, tool: string): string | null => {
  let dir = startDir

  while (true) {
    const candidate = join(dir, 'node_modules', '.bin', tool)

    if (existsSync(candidate)) return candidate
    const parent = dirname(dir)

    if (parent === dir) return null
    dir = parent
  }
}

/**
 * Stages must not go through `pnpm exec`: spawnSync's killSignal reaches only the DIRECT child, so a
 * timeout would kill pnpm while the tool kept writing — after we released the lock.
 *
 * @example
 * runStage('tsc', ['--noEmit'], { cwd: '/repo/pkg', timeout: 20_000 })
 * // => { missing: false, timedOut: false, spawnFailed: false, status: 0, stdout: '', stderr: '' }
 */
export const runStage = (tool: string, args: string[], options: { cwd: string; timeout: number }): StageRun => {
  const bin = resolveBin(options.cwd, tool)

  if (!bin) return { ...MISSING }

  const result = spawnSync(bin, args, {
    cwd: options.cwd,
    encoding: 'utf8',
    timeout: options.timeout,
    killSignal: 'SIGKILL',
    maxBuffer: 8 * 1024 * 1024,
  })

  const code = (result.error as NodeJS.ErrnoException | undefined)?.code

  return {
    missing: false,
    // From the signal, not the status: a killed process reports a null status, same as a spawn failure.
    timedOut: code === 'ETIMEDOUT' || result.signal === 'SIGKILL',
    spawnFailed: Boolean(result.error) && code !== 'ETIMEDOUT',
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  }
}
