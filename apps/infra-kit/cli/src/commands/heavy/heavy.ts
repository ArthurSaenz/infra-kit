import process from 'node:process'

import { heavyBinPath } from 'src/lib/heavy-bin'
import { spawnForwardingSignals } from 'src/lib/spawn-forwarding-signals'

export interface HeavyDeps {
  /** The slot runner to spawn. Defaults to `bin/ik-heavy.mjs` of this package. */
  bin?: string
  env?: NodeJS.ProcessEnv
}

/**
 * Run a command under one of the machine-wide heavy slots: spawn `bin/ik-heavy.mjs -- <command>` with
 * inherited stdio and return its exit code. The command's own output is the only stdout, so this has no
 * JSON result. A bare call passes no command through, and the bin answers with its usage line and 64.
 *
 * @example
 * await heavy(['pnpm', 'run', 'build']) // => { exitCode: 0 }
 */
export const heavy = async (command: string[], deps: HeavyDeps = {}): Promise<{ exitCode: number }> => {
  const bin = deps.bin ?? heavyBinPath()

  const exitCode = await spawnForwardingSignals(process.execPath, [bin, '--', ...command], {
    stdio: 'inherit',
    env: deps.env ?? process.env,
  })

  return { exitCode }
}
