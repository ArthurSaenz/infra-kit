import { launchAgentPath } from 'src/integrations/launchd'

import type { DaemonDeps } from './daemon-deps'

/** How long launchd may take to end the old process; it sends SIGKILL after 5 s. */
const UNLOAD_TIMEOUT_MS = 8_000

const POLL_MS = 250

const HEALTH_TIMEOUT_MS = 10_000

const HEALTH_REQUEST_TIMEOUT_MS = 1_000

const LAST_REQUEST_TIMEOUT_MS = 3_000

type ServiceDeps = Pick<DaemonDeps, 'clock' | 'home' | 'label' | 'launchctl'>

/**
 * Stop the service and wait until launchd has let go of it: `bootout` can return earlier, and a `bootstrap`
 * in that gap fails. An error from `bootout` is not the answer either (36 means "in progress"); only a service
 * that is still loaded at the deadline is.
 */
export const unloadService = async ({ launchctl, label, clock }: ServiceDeps): Promise<void> => {
  if (!(await launchctl.print(label)).loaded) return

  let refusal = ''

  await launchctl.bootout(label).catch((error: Error) => {
    refusal = ` (${error.message})`
  })

  const deadline = clock.now() + UNLOAD_TIMEOUT_MS

  while ((await launchctl.print(label)).loaded) {
    if (clock.now() >= deadline)
      throw new Error(`launchd still holds ${label} — run: launchctl bootout gui/$UID/${label}${refusal}`)

    await clock.sleep(POLL_MS)
  }
}

/** Start the service on the files now on disk. launchd reads a plist only when it loads it, hence `reload`. */
export const startService = async (deps: ServiceDeps, { reload }: { reload: boolean }): Promise<void> => {
  const { launchctl, label, home } = deps

  if (!reload && (await launchctl.print(label)).loaded) {
    await launchctl.kickstart(label)

    return
  }

  await unloadService(deps)

  // launchd refuses to load a disabled label.
  if (await launchctl.readDisabled(label)) await launchctl.enable(label)

  await launchctl.bootstrap(launchAgentPath(home, label))
}

/**
 * Null once the daemon answers as `bundle`; otherwise why it did not within 10 seconds.
 *
 * The seconds are counted per round and capped, not read off the clock: a Mac that sleeps during the wait would
 * otherwise wake up past the deadline. One patient request follows the deadline, for a daemon just about to answer.
 */
export const waitForBundle = async (
  { clock, readHealth }: Pick<DaemonDeps, 'clock' | 'readHealth'>,
  bundle: string,
): Promise<string | null> => {
  let reason: string | null = null

  const ask = async (timeoutMs: number): Promise<boolean> => {
    try {
      const health = await readHealth(timeoutMs)

      reason = health.bundle === bundle ? null : `infra-kit ${health.version} still answers`
    } catch (error) {
      reason = error instanceof Error ? error.message : String(error)
    }

    return reason === null
  }

  for (let waitedMs = 0; waitedMs < HEALTH_TIMEOUT_MS;) {
    const roundStart = clock.now()

    if (await ask(HEALTH_REQUEST_TIMEOUT_MS)) return null

    await clock.sleep(POLL_MS)
    waitedMs += Math.min(clock.now() - roundStart, HEALTH_REQUEST_TIMEOUT_MS + POLL_MS)
  }

  await ask(LAST_REQUEST_TIMEOUT_MS)

  return reason
}
