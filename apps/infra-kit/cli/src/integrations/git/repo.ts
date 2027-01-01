import { $ } from 'zx'

/** Rejects when the working directory is not in a git repository. */
export const verifyInsideRepo = async (): Promise<void> => {
  await $({ quiet: true })`git rev-parse --git-dir`
}

/** Rejects when the repository has no `origin`. */
export const verifyOriginExists = async (): Promise<void> => {
  await $({ quiet: true })`git remote get-url origin`
}

export type IgnoreProbe = { ignored: boolean } | { failure: string }

/**
 * Whether the repo's own rules ignore `file`. The machine's global excludes file is switched off, because it
 * is not part of the repo.
 */
export const probeIgnored = async (cwd: string, file: string): Promise<IgnoreProbe> => {
  const result = await $({
    cwd,
    quiet: true,
    nothrow: true,
  })`git -c core.excludesFile=/dev/null check-ignore -q ${file}`

  if (result.exitCode === 0) return { ignored: true }
  if (result.exitCode === 1) return { ignored: false }

  return { failure: result.stderr.trim() || `exit ${result.exitCode}` }
}
