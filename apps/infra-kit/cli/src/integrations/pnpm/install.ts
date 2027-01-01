import { $ } from 'zx'

/** Installs the dependencies of the workspace at `cwd`. pnpm's errors reach the terminal. */
export const installWorkspace = async (cwd: string): Promise<void> => {
  await $({ cwd })`pnpm install`
}

/**
 * Adds to the lockfile what the manifests need, without installing anything. Explicitly not frozen, because
 * pnpm defaults to frozen under `CI`.
 */
export const completeLockfile = async (cwd: string): Promise<void> => {
  await $({ cwd, quiet: true })`pnpm install --lockfile-only --ignore-scripts --no-frozen-lockfile`
}
