import { spawnSync } from 'node:child_process'
import process from 'node:process'

export interface ProbeResult {
  status: number | null
  stdout: string
}

export interface IkHookProbeDeps {
  /** Runs `command` with `args` under `env`; injected by tests so no real binary is spawned. */
  run: (command: string, args: readonly string[], env: NodeJS.ProcessEnv) => ProbeResult
  /** The PATH this shell resolves `ik-hook` on. */
  path: string | undefined
}

/**
 * `path` comes from the caller: hook-runtime code under this folder reads PATH only as inherited spawn
 * env (`env-inventory.test.ts`), and this probe runs from the commands, not from a hook.
 */
export const defaultIkHookProbeDeps = (path: string | undefined): IkHookProbeDeps => {
  return {
    run: (command, args, env) => {
      const result = spawnSync(command, args, { env, encoding: 'utf8', timeout: 5_000 })

      return { status: result.error ? null : result.status, stdout: result.stdout ?? '' }
    },
    path,
  }
}

/**
 * The lanes `ik-hook --lanes` lists on `deps.path`, or `null` when it does not run there — the state
 * in which every closed lane the settings register denies its tool.
 *
 * @example
 * probeIkHookLanes(defaultIkHookProbeDeps(process.env.PATH)) // => Set { 'bash-deploy', 'bash-advise', … } or null
 */
export const probeIkHookLanes = (deps: IkHookProbeDeps): Set<string> | null => {
  const probe = deps.run('ik-hook', ['--lanes'], { ...process.env, PATH: deps.path })

  if (probe.status !== 0) return null

  return new Set(probe.stdout.split('\n').filter(Boolean))
}
