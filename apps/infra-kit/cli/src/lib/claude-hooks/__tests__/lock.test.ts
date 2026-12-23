// The steal path gets the most coverage, because stale-steal is the lock's PRIMARY correctness
// mechanism. Every case is DETERMINISTIC: staleness is PLANTED on disk, never raced into existence.
//
// Each test gets its own mkdtemp dir and injects `env` instead of mutating process.env, so the file
// is safe under vitest's parallel file runner.
import * as esbuild from 'esbuild'
import type { Buffer } from 'node:buffer'
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import { acquireLock, holdsLock, releaseLock, resolveLockTimings, trySteal } from '../lock'
import type { AcquireOptions } from '../lock'

const NO_ENV = {}

let dir = ''
let bundleDir = ''
let bundledLock = ''

beforeAll(async () => {
  // A child process cannot import the .ts source, so it imports the same module bundled.
  bundleDir = mkdtempSync(join(tmpdir(), 'ik-lock-bundle-'))
  bundledLock = join(bundleDir, 'lock.mjs')

  await esbuild.build({
    entryPoints: [join(import.meta.dirname, '..', 'lock.ts')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    outfile: bundledLock,
  })
}, 60_000)

afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true })
  dir = ''
})

afterAll(() => {
  rmSync(bundleDir, { recursive: true, force: true })
})

const makeLockDir = (): string => {
  dir = mkdtempSync(join(tmpdir(), 'ik-lock-'))

  return dir
}

const acquire = (lockDir: string, options: Omit<AcquireOptions, 'env'>) => {
  return acquireLock(lockDir, { env: NO_ENV, ...options })
}

const cachePath = (lockDir: string, name = 'claude-hook.lock'): string => {
  return join(lockDir, 'node_modules', '.cache', name)
}

// Write a lock record directly, so the state under test exists before any contender runs.
const plantRecord = (lockDir: string, record: string | object, name = 'claude-hook.lock'): string => {
  const path = cachePath(lockDir, name)

  mkdirSync(join(lockDir, 'node_modules', '.cache'), { recursive: true })
  writeFileSync(path, typeof record === 'string' ? record : JSON.stringify(record))

  return path
}

const readNonce = (path: string): string => {
  return (JSON.parse(readFileSync(path, 'utf8')) as { nonce: string }).nonce
}

// So `.steal.*` debris is visible to assertions, not merely absent from the happy path.
const lockArtifacts = (lockDir: string): string[] => {
  const cacheDir = join(lockDir, 'node_modules', '.cache')

  if (!existsSync(cacheDir)) return []

  return readdirSync(cacheDir).filter((entry) => {
    return entry.startsWith('claude-hook.lock')
  })
}

const uuid = (): string => {
  return randomUUID()
}

describe('basic mutual exclusion', () => {
  it('a second acquire at waitMs 0 returns null', () => {
    makeLockDir()
    const first = acquire(dir, { waitMs: 0, staleMs: 60_000 })

    expect(first, 'first acquire must succeed').toBeTruthy()
    expect(acquire(dir, { waitMs: 0, staleMs: 60_000 }), 'second must be refused').toBeNull()
    expect(holdsLock(first), 'the first holder still owns the record').toBe(true)
  })

  // The missing companion to the test above: `waitMs: 0` was pinned, every larger value was not, so
  // an attempt cap silently capped every wait (60s asked, 5.4s given, suite green, QA skipped).
  // Polling is dialled down so this costs ms — the old ceiling at 1ms polling would be ~100ms.
  it('acquireLock waits the full waitMs before giving up — no hidden attempt ceiling', () => {
    makeLockDir()
    // Live pid, fresh record, huge staleMs: the holder is never stealable, so the contender can
    // only ever leave through the deadline.
    const holder = acquire(dir, { waitMs: 0, staleMs: 900_000 })

    expect(holder, 'precondition: the holder must take the lock').toBeTruthy()

    const startedAt = Date.now()
    const contender = acquire(dir, { waitMs: 400, staleMs: 900_000, pollMs: 1 })
    const waited = Date.now() - startedAt

    expect(contender, 'a healthy holder must not be displaced').toBeNull()

    expect(
      waited,
      `asked for 400ms, gave up after ${waited}ms — something is capping the wait again`,
    ).toBeGreaterThanOrEqual(400)

    releaseLock(holder)
  })

  it('staleMs is required — the module refuses to carry a default', () => {
    makeLockDir()

    // A shared default lets a 90s value reach a 600s site, declaring a healthy run stale.
    expect(() => {
      return acquireLock(dir, { waitMs: 0, env: NO_ENV } as unknown as AcquireOptions)
    }).toThrow(/staleMs is required/)
  })
})

// Asserted SEPARATELY: a combined test passes with either check missing — the bug it would exist
// to catch.
describe('staleness', () => {
  it('a lock whose owner pid is dead is stolen immediately', () => {
    makeLockDir()
    // A pid that has certainly exited: spawn a process and let it finish.
    const dead = spawnSync(process.execPath, ['-e', 'process.exit(0)'])

    expect(dead.status).toBe(0)

    // startedAt is NOW, so only the dead pid can make this stale.
    plantRecord(dir, { pid: 999_999, startedAt: Date.now(), nonce: uuid() })

    const handle = acquire(dir, { waitMs: 0, staleMs: 3_600_000 })

    expect(handle, 'a dead owner must be stolen from even with a huge staleMs').toBeTruthy()
    expect(holdsLock(handle)).toBe(true)
  })

  it('a lock older than staleMs is stolen', () => {
    makeLockDir()
    // Our OWN pid, certainly alive, so only the age can make this stale.
    plantRecord(dir, { pid: process.pid, startedAt: Date.now() - 10_000, nonce: uuid() })

    const handle = acquire(dir, { waitMs: 0, staleMs: 1_000 })

    expect(handle, 'an over-age record must be stolen even though its owner is alive').toBeTruthy()
    expect(holdsLock(handle)).toBe(true)
  })

  it('a healthy holder is NOT stolen from', () => {
    makeLockDir()
    const nonce = uuid()

    plantRecord(dir, { pid: process.pid, startedAt: Date.now(), nonce })
    expect(acquire(dir, { waitMs: 0, staleMs: 3_600_000 })).toBeNull()
    expect(readNonce(cachePath(dir)), 'the healthy record is untouched').toBe(nonce)
  })

  it('a truncated or garbage record is stolen, not fatal', () => {
    makeLockDir()
    // What a process that died mid-acquire leaves. Throwing would make the lock permanently
    // unacquirable — every hook silently disabled.
    const path = plantRecord(dir, '{"pid":123,"star')

    // AGED: unreadable only proves a DEAD writer once it is too old to be one still mid-acquire.
    // See writtenWithinGrace in lock.ts.
    const longAgo = new Date(Date.now() - 60_000)

    utimesSync(path, longAgo, longAgo)

    const handle = acquire(dir, { waitMs: 0, staleMs: 3_600_000 })

    expect(handle, 'an unparseable record must be treated as absent').toBeTruthy()
    expect(holdsLock(handle)).toBe(true)
  })

  // The other half of the case above: `wx` leaves the file EMPTY for one syscall, so every healthy
  // acquire is briefly unreadable. That window used to be stolen from — mutual exclusion survived,
  // but the victim then skipped its work in silence.
  it('a holder caught mid-acquire, before its record is written, is NOT stolen from', () => {
    makeLockDir()
    mkdirSync(join(dir, 'node_modules', '.cache'), { recursive: true })

    // Byte-for-byte the state acquireLock occupies between openSync(wx) and writeFileSync.
    const lockPath = cachePath(dir)
    const fd = openSync(lockPath, 'wx')

    try {
      expect(trySteal(lockPath, 900_000), 'a live mid-acquire holder must survive').toBe(false)
      expect(existsSync(lockPath), 'and its lock file must still be at the lock path').toBe(true)
    } finally {
      closeSync(fd)
    }
  })

  // The grace can only make a lock HARDER to steal, so anything it gets wrong turns a transient skip
  // into a permanent one. These three pin the ways it must still let go.

  it('an unreadable record with a FUTURE mtime is still stolen — a clock ahead must not hold the lock', () => {
    makeLockDir()
    const path = plantRecord(dir, '{"pid":123,"star')
    const future = new Date(Date.now() + 3_600_000)

    utimesSync(path, future, future)

    // A negative age also satisfies `< GRACE`, so a one-sided window protects this for the hour.
    const handle = acquire(dir, { waitMs: 0, staleMs: 3_600_000 })

    expect(handle, 'a clock an hour ahead must not make the lock un-acquirable').toBeTruthy()
    releaseLock(handle)
  })

  it('a symlink at the lock path is stolen, not mistaken for a holder mid-acquire', () => {
    makeLockDir()
    const cacheDir = join(dir, 'node_modules', '.cache')

    mkdirSync(cacheDir, { recursive: true })
    const target = join(cacheDir, 'target')

    writeFileSync(target, 'fresh')
    symlinkSync(target, cachePath(dir))

    // `stat` follows the link to a fresh file whose mtime can be refreshed forever, so it never
    // self-heals. `lstat` sees the link, fails isFile(), and lets it be stolen on first contact.
    const handle = acquire(dir, { waitMs: 0, staleMs: 3_600_000 })

    expect(handle, 'a symlink must not be able to pose as a live mid-acquire holder').toBeTruthy()
    releaseLock(handle)
  })

  it('the grace EXPIRES: a fresh unreadable record becomes acquirable, not never', () => {
    makeLockDir()
    plantRecord(dir, '') // empty — exactly what `wx` leaves before the record is written

    const startedAt = Date.now()
    const handle = acquire(dir, { waitMs: 5_000, staleMs: 3_600_000 })
    const waited = Date.now() - startedAt

    expect(handle, 'the grace must expire — otherwise it is a permanent lock, not a window').toBeTruthy()
    expect(waited, `expected a real wait while the grace held, got ${waited}ms`).toBeGreaterThanOrEqual(500)
    releaseLock(handle)
  })
})

describe('the steal path', () => {
  // MUST be launched asynchronously: `spawnSync` in a loop runs them in sequence, so the first wins,
  // exits, and the second legitimately steals from a dead pid — two winners, and no concurrency.
  it('exactly one of two concurrent stealers acquires a stale lock', async () => {
    makeLockDir()
    plantRecord(dir, { pid: 999_999, startedAt: Date.now() - 60_000, nonce: uuid() })

    // Each child STAYS ALIVE briefly, so its rival's liveness check does not see a dead owner and
    // steal legitimately — a different scenario from the one under test.
    const script = `
      import { acquireLock, holdsLock } from ${JSON.stringify(bundledLock)};
      const handle = acquireLock(${JSON.stringify(dir)}, { waitMs: 0, staleMs: 1000, env: {} });
      process.stdout.write(handle && holdsLock(handle) ? 'WON' : 'LOST');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
    `

    const run = async (): Promise<string> => {
      return new Promise((resolvePromise) => {
        const child = spawn(process.execPath, ['--input-type=module', '-e', script])
        let stdout = ''

        child.stdout.on('data', (chunk: Buffer) => {
          stdout += chunk.toString('utf8')
        })

        child.on('close', () => {
          resolvePromise(stdout)
        })
      })
    }

    const results = await Promise.all([run(), run()])

    const winners = results.filter((stdout) => {
      return stdout === 'WON'
    })

    expect(winners.length, `exactly one contender may hold the lock, got ${results.join(',')}`).toBe(1)
  })

  // UNLINKING on nonce mismatch would remove an innocent holder's record mid-pipeline, letting a
  // fresh `wx` succeed against the empty path — two writers, produced BY the lock.
  //
  // It needs the seam: `spawnSync` blocks until the child EXITS, and polling for the record going
  // absent is not an invariant either, since restore legitimately empties the path for two syscalls.
  it('a steal that finds a fresh record restores it instead of unlinking', () => {
    makeLockDir()
    const lockPath = plantRecord(dir, { pid: 999_999, startedAt: Date.now() - 60_000, nonce: uuid() })

    // The innocent holder: live pid, and NOT the record the stealer judged stale.
    const healthyNonce = uuid()
    const healthyRecord = JSON.stringify({ pid: process.pid, startedAt: Date.now(), nonce: healthyNonce })

    let claimObserved: string | null = null

    const stole = trySteal(lockPath, 1_000, {
      onClaimed: (claimPath) => {
        claimObserved = claimPath
        writeFileSync(claimPath, healthyRecord)
      },
    })

    expect(claimObserved, 'precondition: the steal must have reached the claim stage').toBeTruthy()

    // Under `unlink` this record is gone while its owner is mid-pipeline.
    expect(existsSync(lockPath), "the innocent holder's record must be back ON DISK").toBe(true)
    expect(readNonce(lockPath), 'and must be THEIR record, not the stale one').toBe(healthyNonce)

    // Restoring means the stealer did not take ownership; it must go round again.
    expect(stole, 'the caller is told to restart the acquire loop').toBe(true)
    expect(existsSync(claimObserved ?? ''), 'and the claim file is not left behind').toBe(false)
  })

  // With the OBSERVED nonce two stealers rename to the same target, and POSIX lets BOTH win. The
  // DECOY sits at that buggy claim path: naming the claim after the observed record destroys it.
  it('two stealers produce distinct claim paths', () => {
    makeLockDir()
    const observedNonce = 'observed-nonce-fixture'
    const lockPath = plantRecord(dir, { pid: 999_999, startedAt: Date.now() - 60_000, nonce: observedNonce })

    const decoy = `${lockPath}.steal.${observedNonce}`

    writeFileSync(decoy, 'SENTINEL')

    const handle = acquire(dir, { waitMs: 0, staleMs: 1_000 })

    expect(handle, 'the stale record must still be stolen').toBeTruthy()

    expect(existsSync(decoy), 'the observed-nonce claim path must never be the one used').toBe(true)
    expect(readFileSync(decoy, 'utf8'), 'the decoy must be byte-identical').toBe('SENTINEL')

    rmSync(decoy, { force: true })
    releaseLock(handle)
  })

  // Unlinked on EVERY path, so `.cache/` does not accumulate debris across thousands of edits.
  it('no claude-hook.lock* remains after a normal run, including .steal.* debris', () => {
    makeLockDir()
    const clean = acquire(dir, { waitMs: 0, staleMs: 60_000 })

    releaseLock(clean)
    expect(lockArtifacts(dir), 'clean acquire/release leaves nothing').toEqual([])

    // And after a steal, which is the path that creates a claim file in the first place.
    plantRecord(dir, { pid: 999_999, startedAt: Date.now() - 60_000, nonce: uuid() })
    const stolen = acquire(dir, { waitMs: 0, staleMs: 1_000 })

    expect(stolen).toBeTruthy()
    releaseLock(stolen)
    expect(lockArtifacts(dir), 'a steal leaves no .steal.* claim behind').toEqual([])
  })

  // The residual window: a stealer moves a live record off the path, a third process wins `wx`, and
  // the stealer restores the original over it — leaving the third process's record gone.
  it('a third acquirer in the restore window fails holdsLock before writing', () => {
    makeLockDir()
    const path = cachePath(dir)
    const thirdHandle = acquire(dir, { waitMs: 0, staleMs: 60_000 })

    expect(thirdHandle, 'the third acquirer wins wx against an empty path').toBeTruthy()
    expect(holdsLock(thirdHandle), 'and believes it holds, correctly, for now').toBe(true)

    // Simulate the stealer's restore landing on top of it.
    writeFileSync(path, JSON.stringify({ pid: process.pid, startedAt: Date.now(), nonce: uuid() }))

    expect(holdsLock(thirdHandle), 'the clobbered acquirer must detect the loss').toBe(false)
    // And it must not delete the restored holder's record on its way out.
    releaseLock(thirdHandle)
    expect(existsSync(path), 'release must not remove a record that is no longer ours').toBe(true)
  })

  // `.cache` does not exist at the repo root, so `wx` throws ENOENT rather than EEXIST.
  it('acquire succeeds when node_modules/.cache does not exist', () => {
    makeLockDir()
    expect(existsSync(join(dir, 'node_modules')), 'precondition: no node_modules at all').toBe(false)
    const handle = acquire(dir, { waitMs: 0, staleMs: 60_000 })

    expect(handle, 'the cache dir must be created before the first open').toBeTruthy()
    expect(holdsLock(handle)).toBe(true)
  })

  // Folding ENOENT into the EEXIST retry yields a PERMANENT null, and the quality gate would lose its
  // guard while appearing to work. Only EEXIST may retry.
  it('a non-EEXIST fs error propagates and is never treated as a retry condition', () => {
    makeLockDir()
    // A FILE where `node_modules` belongs, so the mkdir fails first — ENOTDIR, not ENOENT. Either
    // way acquire THROWS rather than returning null, so a broken path cannot look like a busy lock.
    writeFileSync(join(dir, 'node_modules'), 'not a directory')

    expect(() => {
      return acquire(dir, { waitMs: 0, staleMs: 60_000 })
    }).toThrow(expect.objectContaining({ code: 'ENOTDIR' }))
  })

  // The same at the open: the lock path is a DIRECTORY, so `wx` cannot create a file. Swallowed as a
  // retry it would spin out the whole waitMs and return a null meaning "someone else holds it".
  it('an ENOENT-class open failure is not swallowed as EEXIST', () => {
    makeLockDir()
    mkdirSync(join(dir, 'node_modules', '.cache', 'claude-hook.lock'), { recursive: true })

    let thrown: unknown = null

    try {
      acquire(dir, { waitMs: 0, staleMs: 60_000 })
    } catch (err) {
      thrown = err
    }

    const code = (thrown as { code?: string } | null)?.code

    expect(code, `a real fs error, got ${code}`).toBeTruthy()
    expect(code).not.toBe('EEXIST')
  })
})

describe('call-site invariants', () => {
  // The edit pipeline holds a lock AT THE REPO ROOT when `.claude/hooks/*` is edited, so a shared
  // filename would turn a 1-10s prettier stage into a refused task completion.
  it('the pipeline lock and the qa lock are different files', () => {
    makeLockDir()
    const pipeline = acquire(dir, { waitMs: 0, staleMs: 120_000 })

    expect(pipeline, 'pipeline takes the default-named lock').toBeTruthy()

    const qa = acquire(dir, { name: 'claude-qa.lock', waitMs: 0, staleMs: 900_000 })

    expect(qa, 'the qa lock must be independent, not blocked by the pipeline lock').toBeTruthy()
    expect(pipeline?.lockPath).not.toBe(qa?.lockPath)

    releaseLock(pipeline)
    releaseLock(qa)
  })
})

// The env seams are test knobs. Unfloored, `CLAUDE_HOOK_LOCK_WAIT_MS=0` or `_STALE_MS=0` in a
// shell would quietly turn the lock off — an env kill switch, which the plan forbids (R8).
describe('seam floors', () => {
  it('the CLAUDE_HOOK_LOCK_POLL_MS seam is floored at 1ms, so 0 cannot spin', () => {
    const timings = resolveLockTimings({ staleMs: 60_000, pollMs: 0, env: { CLAUDE_HOOK_LOCK_POLL_MS: '0' } })

    expect(timings.pollMs).toBe(1)
    expect(resolveLockTimings({ staleMs: 60_000, env: { CLAUDE_HOOK_LOCK_POLL_MS: '-5' } }).pollMs).toBe(1)
    expect(resolveLockTimings({ staleMs: 60_000, env: { CLAUDE_HOOK_LOCK_POLL_MS: '7' } }).pollMs).toBe(7)
  })

  it('the CLAUDE_HOOK_LOCK_WAIT_MS seam is floored at 1000ms, so 0 cannot skip the wait', () => {
    expect(resolveLockTimings({ staleMs: 60_000, env: { CLAUDE_HOOK_LOCK_WAIT_MS: '0' } }).waitMs).toBe(1_000)
    expect(resolveLockTimings({ staleMs: 60_000, env: { CLAUDE_HOOK_LOCK_WAIT_MS: '5000' } }).waitMs).toBe(5_000)

    // Behaviourally: a contender against a healthy holder still waits the floor out.
    makeLockDir()
    const holder = acquire(dir, { waitMs: 0, staleMs: 900_000 })

    expect(holder).toBeTruthy()

    const startedAt = Date.now()

    const contender = acquireLock(dir, {
      waitMs: 0,
      staleMs: 900_000,
      pollMs: 5,
      env: { CLAUDE_HOOK_LOCK_WAIT_MS: '0' },
    })

    const waited = Date.now() - startedAt

    expect(contender).toBeNull()
    expect(waited, `the 0 override must be floored, waited ${waited}ms`).toBeGreaterThanOrEqual(1_000)
    releaseLock(holder)
  })

  it('the CLAUDE_HOOK_LOCK_STALE_MS seam is floored at 1000ms, so 0 cannot steal a healthy holder', () => {
    expect(resolveLockTimings({ staleMs: 60_000, env: { CLAUDE_HOOK_LOCK_STALE_MS: '0' } }).staleMs).toBe(1_000)
    expect(resolveLockTimings({ staleMs: 60_000, env: { CLAUDE_HOOK_LOCK_STALE_MS: '3000' } }).staleMs).toBe(3_000)

    // Behaviourally: a live holder 200ms old survives `_STALE_MS=0`, where unfloored it would be stolen.
    makeLockDir()
    const nonce = uuid()

    plantRecord(dir, { pid: process.pid, startedAt: Date.now() - 200, nonce })

    const contender = acquireLock(dir, { waitMs: 0, staleMs: 900_000, env: { CLAUDE_HOOK_LOCK_STALE_MS: '0' } })

    expect(contender).toBeNull()
    expect(readNonce(cachePath(dir)), 'the healthy record is untouched').toBe(nonce)
  })

  it('an option value is not floored, and an unset or garbage seam leaves it alone', () => {
    expect(resolveLockTimings({ waitMs: 0, staleMs: 500, env: {} })).toEqual({ waitMs: 0, staleMs: 500, pollMs: 50 })

    expect(
      resolveLockTimings({
        waitMs: 0,
        staleMs: 500,
        env: { CLAUDE_HOOK_LOCK_WAIT_MS: '', CLAUDE_HOOK_LOCK_STALE_MS: 'x' },
      }),
    ).toEqual({ waitMs: 0, staleMs: 500, pollMs: 50 })
  })
})
