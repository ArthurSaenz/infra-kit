import process from 'node:process'

import { matchesCommandDeclined } from 'src/lib/errors/command-declined-error'
import { matchesPromptCancellation } from 'src/lib/errors/is-prompt-cancellation'
import { StructuredRefusalError } from 'src/lib/errors/structured-refusal-error'
import { emit } from 'src/lib/json-output'
import { logger } from 'src/lib/logger'

export interface ExitForErrorDeps {
  exit: (code: number) => never
  emit: typeof emit
  logger: Pick<typeof logger, 'info' | 'error'>
}

const DEFAULT_DEPS: ExitForErrorDeps = { exit: process.exit, emit, logger }

/**
 * The top-level catch of `entry/cli.ts`: turn whatever escaped `parseAsync` into a message and an exit
 * code. Three branches, in this order:
 *
 * 1. a prompt cancellation (Ctrl-C / Esc) or a declined confirm exits 0 — a deliberate back-out, not a
 *    failure;
 * 2. a `StructuredRefusalError` emits its payload (stdout, `--json` only), logs its message and exits
 *    with the error's own code;
 * 3. anything else emits `{ status: 'error', message }` (stdout, `--json` only), logs its message and
 *    exits 1.
 *
 * Extracted from `entry/cli.ts` — which runs at import time and so cannot be unit-tested — with the
 * process seams injectable. `deps` exist for the test; production callers pass nothing.
 */
export const exitForError = (error: unknown, deps: ExitForErrorDeps = DEFAULT_DEPS): never => {
  if (matchesPromptCancellation(error) || matchesCommandDeclined(error)) {
    deps.logger.info('Operation cancelled.')

    return deps.exit(0)
  }

  // `emit` writes only under `jsonOutput.enabled`, so it is called unconditionally: the branch stays
  // one shape whether or not `--json` was given, and a refusal thrown before `preAction` resolved the
  // flag simply emits nothing. The message always reaches stderr.
  if (error instanceof StructuredRefusalError) {
    deps.emit({ structuredContent: error.structuredContent })
    deps.logger.error(error.message)

    return deps.exit(error.exitCode)
  }

  const message = error instanceof Error ? error.message : String(error)

  // A document under `--json` too, like the refusals above. Empty stdout forced a machine reader to
  // scrape stderr for the reason; `status: 'error'` tells a crash from a refusal by one key.
  deps.emit({ structuredContent: { status: 'error', message } })
  deps.logger.error(message)

  return deps.exit(1)
}
