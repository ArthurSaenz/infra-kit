import * as fs from 'node:fs'
import * as path from 'node:path'

/**
 * Copy the bundle of `src/entry/event-child.ts`, emitted beside this one, into the session's own folder and return
 * the copy's path. An auto-update replaces the global CLI's `dist` while a session runs, and the next restart
 * would then spawn a child of another version, or none.
 */
export const pinEventChild = (sessionDir: string): string => {
  const pinned = path.join(sessionDir, 'event-child.mjs')

  fs.copyFileSync(new URL('./event-child.js', import.meta.url), pinned)

  return pinned
}
