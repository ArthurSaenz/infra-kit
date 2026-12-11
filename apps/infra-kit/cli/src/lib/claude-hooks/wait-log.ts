import { appendFileSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'

type Env = Record<string, string | undefined>

/** An integer env seam, or `fallback` when unset, empty or not a number. Callers apply the floor. */
export const envInt = (name: string, fallback: number, env: Env = process.env): number => {
  const raw = env[name]

  if (raw === undefined || raw === '') return fallback
  const parsed = Number.parseInt(raw, 10)

  return Number.isFinite(parsed) ? parsed : fallback
}

/** The `code` of a Node system error, or `undefined` for anything else. */
export const errorCode = (err: unknown): string | undefined => {
  if (typeof err !== 'object' || err === null || !('code' in err)) return undefined

  return typeof err.code === 'string' ? err.code : undefined
}

// Per user, not per checkout or per TMPDIR: every repo carrying these hooks must land in ONE log,
// and a session launched with its own TMPDIR would silently split it.
// CLAUDE_HOOK_LOG_DIR is a TEST SEAM only, like the CLAUDE_HOOK_LOCK_* overrides in lock.ts.
export const waitLogDir = (env: Env = process.env): string => {
  return env.CLAUDE_HOOK_LOG_DIR || join(homedir(), '.cache', 'claude-hooks')
}

const WAIT_LOG = 'waits.jsonl'
const ROTATE_BYTES = 256 * 1024
const KEEP_ROTATED = 4
const ROTATED = /^waits\.(\d+)\.\d+\.jsonl$/

const pruneRotations = (dir: string): void => {
  const rotated = readdirSync(dir)
    .map((name) => {
      return { name, at: Number(ROTATED.exec(name)?.[1]) }
    })
    .filter(({ at }) => {
      return Number.isFinite(at)
    })
    .sort((a, b) => {
      return a.at - b.at
    })

  for (const { name } of rotated.slice(0, -KEEP_ROTATED)) rmSync(join(dir, name), { force: true })
}

// Rename, never read-modify-write: concurrent gates append without holding any lock, and a rename
// is atomic, so a racing append lands whole in either file. The name is unique per rotator, so two
// gates rotating at once cannot rename over each other's history.
const rotateIfLarge = (dir: string, path: string): void => {
  try {
    if (statSync(path).size <= ROTATE_BYTES) return
    renameSync(path, join(dir, `waits.${Date.now()}.${process.pid}.jsonl`))
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return // nothing to rotate, or another gate already did

    throw err
  }

  pruneRotations(dir)
}

export interface WaitLogOptions {
  /**
   * The running CLI's version. A parameter, not an import: the `ik-hook` bin stays lean, and
   * importing package.json would drag the whole manifest into its bundle.
   */
  cliVersion: string
  env?: Env
}

/**
 * Append one JSON line to the per-user wait log. Never throws: a log that cannot be written must not
 * block a gate, so the failure is returned as an stderr line for the caller to print, and the gate
 * carries on.
 *
 * `impl` and `cliVersion` go last so a record cannot overwrite them. The legacy `.mjs` gate writes
 * neither, which is how the README query tells the two writers apart in one mixed log.
 *
 * @example
 * appendWaitRecord({ event: 'start', id: 'a' }, { cliVersion: '0.51.0' })
 * // => null; waits.jsonl gains {"ts":…,"event":"start","id":"a","impl":"cli","cliVersion":"0.51.0"}
 */
export const appendWaitRecord = (record: Record<string, unknown>, options: WaitLogOptions): string | null => {
  try {
    const dir = waitLogDir(options.env)
    const path = join(dir, WAIT_LOG)

    mkdirSync(dir, { recursive: true })
    rotateIfLarge(dir, path)
    // One write per line through O_APPEND: lines from concurrent gates interleave whole, never torn.
    const line = { ts: Date.now(), ...record, impl: 'cli', cliVersion: options.cliVersion }

    appendFileSync(path, `${JSON.stringify(line)}\n`)

    return null
  } catch (err) {
    const reason = errorCode(err) ?? (err instanceof Error ? err.message : String(err))

    return `claude-hooks: wait log not written (${reason})\n`
  }
}
