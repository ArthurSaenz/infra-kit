import { z } from 'zod'

import { logger } from 'src/lib/logger'
import { realDaemonDeps, removeDaemon } from 'src/lib/machine'
import type { DaemonDeps, RemoveDaemonOutcome } from 'src/lib/machine'
import { textContent } from 'src/types'

const REINSTALL_HINT = 'Updates do not install it again. To install it, run: infra-kit setup'

const MESSAGES: Record<RemoveDaemonOutcome, string> = {
  removed: `Removed the infra-kit machine daemon, its launchd service and its files. ${REINSTALL_HINT}`,
  'not-installed': `The infra-kit machine daemon is not installed. ${REINSTALL_HINT}`,
  'skipped-platform': 'Nothing to remove: the infra-kit machine daemon runs on macOS only.',
}

/** `daemon-remove --json`. */
export const daemonRemoveOutputSchema = {
  outcome: z.enum(['removed', 'not-installed', 'skipped-platform']),
}

/**
 * Remove the machine daemon and keep it removed.
 *
 * No confirm step, under --agent included (LOW_RISK_MUTATING_ALLOWLIST): the host's permission prompt on
 * the argv is the gate, and `infra-kit setup` installs the daemon again.
 */
export const daemonRemove = async (deps: DaemonDeps = realDaemonDeps()) => {
  const structuredContent: z.infer<z.ZodObject<typeof daemonRemoveOutputSchema>> = { outcome: await removeDaemon(deps) }

  logger.info(MESSAGES[structuredContent.outcome])

  return { content: textContent(JSON.stringify(structuredContent, null, 2)), structuredContent }
}
