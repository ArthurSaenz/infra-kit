import { dirname } from 'node:path'

import { acquireLock, holdsLock, releaseLock } from 'src/lib/claude-hooks/lock'
import type { LockHandle } from 'src/lib/claude-hooks/lock'

import type { DaemonDeps } from './daemon-deps'
import { daemonFiles } from './daemon-files'

const POLL_MS = 250

/**
 * Longer than one whole run, which takes at most 138 s with every step at its limit: recovery 24, self-checks 23,
 * swap 24, and 22 each for the rollback, the second try and its rollback. `install-daemon.test.ts` measures it. It
 * must also stay under the 180 s after which the background pass kills a setup.
 */
const WAIT_MS = 150_000

/** A dead holder is noticed at once, by its pid. This covers only a pid that another process has taken over. */
const STALE_MS = 30 * 60 * 1000

/**
 * Run `action` as the only process that changes this machine's daemon. Everything it decides on must be read
 * inside: the files, the plist and the removal mark are another run's to change until the lock is held.
 *
 * `action` gets a check that throws once the lock is gone. A Mac that sleeps past `STALE_MS` in the middle of a run
 * wakes up with the run alive and its lock open to others, so call it right before a change.
 */
export const withDaemonLock = async <T>(
  { home, clock }: DaemonDeps,
  action: (assertHeld: () => void) => Promise<T>,
): Promise<T> => {
  const lockPath = daemonFiles(home).lock
  // `env: {}`: the lock's timing seams are for hook tests and must not reach a user's setup.
  const options = { lockPath, waitMs: 0, staleMs: STALE_MS, env: {} }
  let handle: LockHandle | null = acquireLock(dirname(lockPath), options)

  let waitedMs = 0

  while (handle === null) {
    if (waitedMs >= WAIT_MS) throw new Error(`another infra-kit process has held ${lockPath} for too long`)

    await clock.sleep(POLL_MS)
    waitedMs += POLL_MS
    handle = acquireLock(dirname(lockPath), options)
  }

  try {
    return await action(() => {
      if (!holdsLock(handle)) throw new Error('another infra-kit process took over while this one was suspended')
    })
  } finally {
    releaseLock(handle)
  }
}
