import { $ } from 'zx'

/** Opens a checkout in GitHub Desktop, then waits: it drops a second open that follows at once. */
export const openInGithubDesktop = async (directory: string): Promise<void> => {
  await $`github ${directory}`
  await $`sleep 5`
}
