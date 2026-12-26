import { z } from 'zod'

import { agentMode } from 'src/lib/agent-mode'
import { StructuredRefusalError } from 'src/lib/errors/structured-refusal-error'

export type InvokeRefusalReason =
  'no_lambdas' | 'invalid_manifest' | 'invalid_event' | 'event_required' | 'body_not_supported' | 'handler_not_built'

/** Every invoke refusal is exit 2: no handler ran. */
export const invokeRefusal = (
  reason: InvokeRefusalReason,
  stderrExcerpt: string,
  remediation: string,
  cause: Record<string, unknown> = {},
): StructuredRefusalError => {
  return new StructuredRefusalError({ status: 'refused', reason, ...cause }, 2, {
    operation: 'invoke a Lambda locally',
    remediation,
    stderrExcerpt,
  })
}

/** Refuse a missing or unknown name, with the valid ones as `choices`: names are per repo, so nobody can guess one. */
export const refuseName = (argument: 'app' | 'function', given: string | undefined, valid: string[]): never => {
  const names = valid.toSorted() as [string, ...string[]]

  throw new StructuredRefusalError(
    {
      status: 'argument_required',
      argument,
      choices: z.toJSONSchema(z.object({ [argument]: z.enum(names) })),
      agentMode: agentMode.source,
    },
    2,
    {
      operation: 'pick the Lambda to invoke',
      remediation: `pass one of: ${names.join(', ')}`,
      stderrExcerpt: given === undefined ? `no ${argument} given` : `"${given}" is not a known ${argument}`,
    },
  )
}
