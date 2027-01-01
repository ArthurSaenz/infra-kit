// Advisory file lock for hooks that must not run concurrently with themselves. Node stdlib only.
//
// Protects the per-package tsbuildinfo and the source files `prettier --write` / `eslint --fix`
// rewrite WHOLE — two whole-file rewrites interleaving on one path lose the user's source.
//
// STALE-STEAL IS THE PRIMARY CORRECTNESS MECHANISM. `releaseLock` in a `finally` is only a latency
// optimization, since `finally` does not run on the SIGKILL the harness sends at its timeout.
import { randomUUID } from 'node:crypto'
import { closeSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import process from 'node:process'

import { envInt, errorCode } from './wait-log'

type Env = Record<string, string | undefined>

interface LockRecord {
  nonce: string
  pid?: unknown
  startedAt?: unknown
}

export interface LockHandle {
  lockPath: string
  nonce: string
}

// There is no stdlib sync sleep, and a spin loop would fight the tool processes for the same core.
const sleepSync = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

// Unreadable => ABSENT, not fatal: the writer died mid-acquire, which is what steal exists to clear.
const readRecord = (path: string): LockRecord | null => {
  try {
    const record: unknown = JSON.parse(readFileSync(path, 'utf8'))

    if (typeof record !== 'object' || record === null) return null
    if (!('nonce' in record) || typeof record.nonce !== 'string') return null

    return record as LockRecord
  } catch {
    return null
  }
}

// `wx` creates the file EMPTY and writes the record a syscall later, so every healthy acquire is
// briefly unreadable. mtime separates "died mid-acquire" (steal) from "still mid-acquire" (leave).
const ACQUIRE_GRACE_MS = 1_000

// Wrong here means a lock nobody can acquire, so every branch fails toward NOT protecting.
const writtenWithinGrace = (lockPath: string): boolean => {
  try {
    // lstat, not stat: a symlink to any fresh file would pose as a holder, and never expire.
    const stats = lstatSync(lockPath)

    if (!stats.isFile()) return false // a directory here is an fs fault — let it throw upstream

    // Symmetric: `>= 0` would reject a just-created file, whose mtime can sit a fraction of a ms
    // ahead of a truncated Date.now(); one-sided `< GRACE` lets a skewed clock hold forever.
    return Math.abs(Date.now() - stats.mtimeMs) < ACQUIRE_GRACE_MS
  } catch {
    return false // gone: no holder left to protect
  }
}

// `process.kill(pid, 0)` sends no signal, it only asks whether the pid is signalable. ESRCH means
// gone (steal); EPERM means alive under another user, so NOT stale.
const hasStaleLock = (record: LockRecord | null, staleMs: number, lockPath: string): boolean => {
  if (!record || typeof record.pid !== 'number' || typeof record.startedAt !== 'number') {
    return !writtenWithinGrace(lockPath)
  }
  if (Date.now() - record.startedAt > staleMs) return true

  try {
    process.kill(record.pid, 0)
  } catch (err) {
    if (errorCode(err) === 'ESRCH') return true
  }

  return false
}

export interface StealOptions {
  onClaimed?: (claimPath: string) => void
}

/**
 * Displace an apparently-stale holder. True => restart the acquire loop; false => holder is healthy.
 *
 * `onClaimed` is a TEST SEAM: the mismatch branch needs a healthy holder to acquire inside the
 * two-syscall window below, which cannot be raced reliably nor reproduced single-threaded.
 *
 * @example
 * trySteal('/pkg/node_modules/.cache/claude-hook.lock', 120_000) // => true when the holder is dead
 */
export const trySteal = (lockPath: string, staleMs: number, { onClaimed }: StealOptions = {}): boolean => {
  const observedBefore = readRecord(lockPath)

  if (!hasStaleLock(observedBefore, staleMs, lockPath)) return false

  // Our OWN fresh nonce, never the observed one: with the observed nonce two stealers rename to the
  // same target, and POSIX rename-over-existing succeeds silently — so both believe they won.
  const claim = `${lockPath}.steal.${randomUUID()}`

  try {
    renameSync(lockPath, claim)
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return true // another contender moved it first; let `wx` decide

    throw err
  }

  let restored = false

  try {
    onClaimed?.(claim)
    const observedAfter = readRecord(claim)

    // RESTORE, never unlink. If a healthy holder acquired in the gap, the record we moved is THEIRS
    // — unlinking leaves them running while a fresh `wx` succeeds against the empty path.
    // `?.nonce` both sides: garbage equals garbage, so it is stolen rather than restored forever.
    if (observedAfter?.nonce !== observedBefore?.nonce) {
      renameSync(claim, lockPath)
      restored = true
    }

    return true
  } finally {
    if (!restored) rmSync(claim, { force: true }) // no `.steal.*` debris on any path
  }
}

// Bounds the one unbounded shape: steal succeeds, a third party wins the `wx`, repeat. Counts
// STEALS, not attempts — as an attempt cap it capped the WAIT too: 60s asked, 5.4s given.
const MAX_STEALS = 100

const POLL_MS = 50

// The env seams are test knobs, floored so none can act as a switch: a 0 wait or a 0 stale would
// turn the lock off rather than tune it. Option values are NOT floored — `waitMs: 0` is a real call.
const POLL_FLOOR_MS = 1
const WAIT_FLOOR_MS = 1_000
const STALE_FLOOR_MS = 1_000

export interface AcquireOptions {
  name?: string
  /** The whole path, for a lock that belongs to no package; replaces `<dir>/node_modules/.cache/<name>`. */
  lockPath?: string
  waitMs?: number
  staleMs: number
  /** Overridable so a test can pin the waitMs contract in ms rather than seconds. */
  pollMs?: number
  /** Where the `CLAUDE_HOOK_LOCK_*` seams are read; tests inject this instead of mutating env. */
  env?: Env
}

const flooredSeam = (env: Env, name: string, fallback: number, floor: number): number => {
  const fromEnv = envInt(name, Number.NaN, env)

  return Number.isNaN(fromEnv) ? fallback : Math.max(floor, fromEnv)
}

export interface LockTimings {
  waitMs: number
  staleMs: number
  pollMs: number
}

/**
 * The timings `acquireLock` runs with: an env seam overrides the option, floored. Exported so the
 * poll floor — which has no observable effect but CPU — can be pinned by a test.
 *
 * @example
 * resolveLockTimings({ staleMs: 120_000, env: { CLAUDE_HOOK_LOCK_WAIT_MS: '0' } })
 * // => { waitMs: 1000, staleMs: 120000, pollMs: 50 }
 */
export const resolveLockTimings = (options: AcquireOptions): LockTimings => {
  const { waitMs = 2000, staleMs, pollMs = POLL_MS, env = process.env } = options

  return {
    waitMs: flooredSeam(env, 'CLAUDE_HOOK_LOCK_WAIT_MS', waitMs, WAIT_FLOOR_MS),
    staleMs: flooredSeam(env, 'CLAUDE_HOOK_LOCK_STALE_MS', staleMs, STALE_FLOOR_MS),
    // Floored at 1ms: a 0 would spin, fighting the tool processes for the same core.
    pollMs: Math.max(POLL_FLOOR_MS, envInt('CLAUDE_HOOK_LOCK_POLL_MS', pollMs, env)),
  }
}

// Create-or-fail, atomic at the syscall level. This, not the record contents, picks the winner.
// null => EEXIST; every other error propagates, since ENOENT on acquire is a BUG, never a retry.
const tryCreate = (lockPath: string): number | null => {
  try {
    return openSync(lockPath, 'wx')
  } catch (err) {
    if (errorCode(err) !== 'EEXIST') throw err

    return null
  }
}

const writeRecord = (fd: number, nonce: string): void => {
  try {
    // The NONCE is the identity, not the pid: a recycled pid would make a dead holder look alive.
    writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAt: Date.now(), nonce }))
  } finally {
    closeSync(fd)
  }
}

/**
 * Acquire the lock at `<dir>/node_modules/.cache/<name>`; null if not taken within `waitMs`.
 *
 * `staleMs` is REQUIRED with no default — the invariant is per call site,
 * `staleMs > that site's harness timeout > its stage budget`, and a 90s value at a 600s site would
 * declare a healthy run stale. `name` is explicit because the edit pipeline already holds a lock at
 * the repo root whenever a root-level file is edited.
 *
 * @example
 * const handle = acquireLock('/repo/pkg', { waitMs: 8_000, staleMs: 120_000 })
 * // => { lockPath: '/repo/pkg/node_modules/.cache/claude-hook.lock', nonce: '…' }, or null
 */
export const acquireLock = (dir: string, options: AcquireOptions): LockHandle | null => {
  const { name = 'claude-hook.lock', staleMs } = options

  if (typeof staleMs !== 'number' || !Number.isFinite(staleMs)) {
    throw new TypeError('acquireLock: staleMs is required — see the per-call-site invariant.')
  }

  const timings = resolveLockTimings(options)
  const lockPath = options.lockPath ?? join(dir, 'node_modules', '.cache', name)

  // Before the first open, because `.cache` does not exist at the repo root and `wx` would throw
  // ENOENT rather than EEXIST.
  mkdirSync(dirname(lockPath), { recursive: true })

  const deadline = Date.now() + timings.waitMs
  let steals = 0

  // Deadline-bound, not attempt-bound: an attempt count is a second, invisible ceiling on the wait.
  while (true) {
    const nonce = randomUUID()
    const fd = tryCreate(lockPath)

    if (fd !== null) {
      writeRecord(fd, nonce)

      return { lockPath, nonce }
    }

    // A steal winner comes back through this same `wx` rather than renaming its way in: a third
    // process may have acquired cleanly in the gap, and rename-then-write would clobber it.
    if (trySteal(lockPath, timings.staleMs)) {
      steals += 1
      if (steals >= MAX_STEALS) return null // stealable records keep appearing; give up
      continue
    }
    // Only consulted when steal declines, so `waitMs: 0` means "wait for nobody", not "try once".
    if (Date.now() >= deadline) return null
    sleepSync(timings.pollMs)
  }
}

/**
 * Call immediately after acquire, BEFORE the first stage: a stealer can move a live record off the
 * path, a third process win `wx` against the empty path, and the stealer restore the original over
 * it — leaving that third process holding a lock whose record is gone. Closes that window; only
 * narrows the general one, being an instant read before a multi-second spawn.
 */
export const holdsLock = (handle: LockHandle | null): boolean => {
  if (!handle) return false

  return readRecord(handle.lockPath)?.nonce === handle.nonce
}

// Only if the record is still ours, so a process that already lost the lock cannot delete the
// current holder's record on its way out.
export const releaseLock = (handle: LockHandle | null): void => {
  if (!holdsLock(handle) || !handle) return
  rmSync(handle.lockPath, { force: true })
}
