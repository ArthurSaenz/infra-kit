import * as esbuild from 'esbuild'
import * as fs from 'node:fs'
import * as path from 'node:path'

import { eventChildBuildOptions } from '../../../../scripts/build.js'

/**
 * Stands in for `src/dev/event-child-file` under vitest, where no built bundle lies beside the source. It writes
 * the same program, built from the source, so a runner under test starts real backend processes:
 *
 * `vi.mock('src/dev/event-child-file', () => import('./session/pin-event-child'))`
 */
let bundle: Uint8Array | undefined

export const pinEventChild = (sessionDir: string): string => {
  bundle ??= esbuild.buildSync({ ...eventChildBuildOptions, write: false }).outputFiles[0]!.contents

  const pinned = path.join(sessionDir, 'event-child.mjs')

  fs.writeFileSync(pinned, bundle)

  return pinned
}
