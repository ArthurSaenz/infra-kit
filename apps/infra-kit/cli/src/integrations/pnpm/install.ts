import { $ } from 'zx'

/** Installs the dependencies of the workspace at `cwd`. pnpm's errors reach the terminal. */
export const installWorkspace = async (cwd: string): Promise<void> => {
  await $({ cwd })`pnpm install`
}
