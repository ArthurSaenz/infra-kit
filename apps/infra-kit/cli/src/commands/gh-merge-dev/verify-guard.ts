import fs from 'node:fs/promises'
import path from 'node:path'

import { getMainRepoRoot } from 'src/integrations/git'
import { agentMode, hasAgentMode } from 'src/lib/agent-mode'
import { StructuredRefusalError } from 'src/lib/errors/structured-refusal-error'

import { DEFAULT_VERIFY_COMMAND } from './merge-run'

/** Whether the repo root has a `qa` script; `false` when there is no readable root `package.json`. */
const hasRootQaScript = async (): Promise<boolean> => {
  try {
    const manifest = JSON.parse(await fs.readFile(path.join(await getMainRepoRoot(), 'package.json'), 'utf8')) as {
      scripts?: Record<string, string>
    }

    return Boolean(manifest.scripts?.qa)
  } catch {
    return false
  }
}

/**
 * Refuse an agent's merge run that would push branches nobody checked: no `--verify` at all, or the
 * bare install tier in a repo that has a `qa` script. A human chooses the tier and is never refused.
 */
export const assertAgentVerify = async (verify: boolean | string | undefined): Promise<void> => {
  if (!hasAgentMode() || typeof verify === 'string') return

  const hasQa = await hasRootQaScript()

  if (verify && !hasQa) return

  const required = hasQa ? `--verify='${DEFAULT_VERIFY_COMMAND} && pnpm run qa'` : '--verify'

  throw new StructuredRefusalError(
    { status: 'argument_required', argument: 'verify', required, agentMode: agentMode.source },
    2,
    {
      operation: 'merge without checking the result',
      stderrExcerpt: hasQa
        ? 'this repo has a `qa` script, and an agent run must pass it before a branch is pushed'
        : 'an agent run must check each merge before it is pushed',
      remediation: `add ${required}`,
    },
  )
}
