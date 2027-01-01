import { Buffer } from 'node:buffer'
import fs from 'node:fs'

export const LOG_MAX_BYTES = 1024 * 1024

export type DaemonLog = (event: string, fields?: Readonly<Record<string, string | number>>) => void

const sizeOf = (file: string): number => {
  return fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0
}

/**
 * The daemon's own log: one JSON object per line, mode 0600, one old file kept at `<file>.1`. Callers pass
 * names and numbers only, never a request body or an environment value.
 *
 * A write that fails is dropped: a full disk must not stop the daemon.
 */
export const createDaemonLog = (
  file: string,
  now: () => Date = () => {
    return new Date()
  },
): DaemonLog => {
  return (event, fields = {}) => {
    const line = `${JSON.stringify({ time: now().toISOString(), event, ...fields })}\n`

    try {
      if (sizeOf(file) + Buffer.byteLength(line) > LOG_MAX_BYTES) fs.renameSync(file, `${file}.1`)

      fs.appendFileSync(file, line, { mode: 0o600 })
    } catch {
      // See the function doc.
    }
  }
}

/** launchd appends to the stderr file for as long as the machine lives, and nothing else bounds it. */
export const trimStderrLog = (file: string): void => {
  try {
    if (sizeOf(file) > LOG_MAX_BYTES) fs.truncateSync(file)
  } catch {
    // Retried at the next start.
  }
}
