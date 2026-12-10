import { Buffer } from 'node:buffer'
import { z } from 'zod'

import { OperationError } from 'src/lib/errors/operation-error'

const DOPPLER_API_BASE = 'https://api.doppler.com'

const DEFAULT_TIMEOUT_MS = 20_000

interface FetchDopplerConfigOptions {
  /** A service token: it selects one config by itself, so no project or config is sent. */
  token: string
  apiBase?: string
  timeoutMs?: number
}

const responseSchema = z.object({
  secrets: z.record(z.string(), z.object({ computed: z.string().nullish() })),
})

/** No cause and no response text: either could carry the token or a secret into the log. */
const failure = (reason: string): OperationError => {
  return new OperationError(undefined, {
    operation: 'read the Doppler config',
    remediation: 'check the service token and that api.doppler.com is reachable',
    stderrExcerpt: reason,
  })
}

/**
 * Read one Doppler config as a flat key-to-value map, the way DopplerHQ/secrets-fetch-action does:
 * https://github.com/DopplerHQ/secrets-fetch-action/blob/451892f16195f9ac360e1a5bcbf0b5fd0e957534/doppler.js#L83-L108
 *
 * @example
 * await fetchDopplerConfig({ token }) // { DOPPLER_PROJECT: 'hulyo', DOPPLER_CONFIG: 'arthur', AWS_REGION: '…' }
 */
export const fetchDopplerConfig = async (options: FetchDopplerConfigOptions): Promise<Record<string, string>> => {
  const { token, apiBase = DOPPLER_API_BASE, timeoutMs = DEFAULT_TIMEOUT_MS } = options

  // A service token is the user name of a Basic credential with an empty password.
  const credential = Buffer.from(`${token}:`).toString('base64')

  const response = await fetch(`${apiBase}/v3/configs/config/secrets`, {
    headers: {
      authorization: `Basic ${credential}`,
      accept: 'application/json',
    },
    signal: AbortSignal.timeout(timeoutMs),
  }).catch((error: unknown) => {
    const timedOut = error instanceof Error && error.name === 'TimeoutError'

    throw failure(timedOut ? `Doppler did not answer within ${timeoutMs} ms` : 'the request to Doppler failed')
  })

  if (!response.ok) throw failure(`Doppler answered HTTP ${response.status}`)

  const body: unknown = await response.json().catch(() => {
    throw failure('the Doppler response is not JSON')
  })

  const parsed = responseSchema.safeParse(body)

  if (!parsed.success) throw failure('the Doppler response has an unexpected shape')

  return Object.fromEntries(
    Object.entries(parsed.data.secrets).map(([key, secret]) => {
      return [key, secret.computed ?? '']
    }),
  )
}
