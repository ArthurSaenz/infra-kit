import { Buffer } from 'node:buffer'
import { z } from 'zod'

import { DEFAULT_TIMEOUT_MS, DOPPLER_API_BASE, requestFailure, requestJson } from './doppler-request'

interface FetchDopplerConfigOptions {
  token: string
  /**
   * The config to read. Sent only with a service-account or personal token, which can read many
   * configs; a service token (`dp.st.`) selects its one config by itself.
   */
  target: { project: string; config: string }
  apiBase?: string
  timeoutMs?: number
}

const OPERATION = 'read the Doppler config'
const REMEDIATION = 'check the Doppler credential, its access to the config, and that api.doppler.com is reachable'

const responseSchema = z.object({
  secrets: z.record(z.string(), z.object({ computed: z.string().nullish() })),
})

/**
 * Read one Doppler config as a flat key-to-value map, the way DopplerHQ/secrets-fetch-action does:
 * https://github.com/DopplerHQ/secrets-fetch-action/blob/451892f16195f9ac360e1a5bcbf0b5fd0e957534/doppler.js#L83-L108
 *
 * @example
 * await fetchDopplerConfig({ token, target }) // { DOPPLER_PROJECT: 'hulyo', DOPPLER_CONFIG: 'arthur', … }
 */
export const fetchDopplerConfig = async (options: FetchDopplerConfigOptions): Promise<Record<string, string>> => {
  const { token, target, apiBase = DOPPLER_API_BASE, timeoutMs = DEFAULT_TIMEOUT_MS } = options

  const url = new URL(`${apiBase}/v3/configs/config/secrets`)

  // The same rule as the action (index.js#L32-L35).
  if (/^dp\.(?:sa|said|pt)\./.test(token)) {
    url.searchParams.set('project', target.project)
    url.searchParams.set('config', target.config)
  }

  // The token is the user name of a Basic credential with an empty password.
  const credential = Buffer.from(`${token}:`).toString('base64')

  const body = await requestJson({
    url: url.href,
    init: { headers: { authorization: `Basic ${credential}`, accept: 'application/json' } },
    timeoutMs,
    party: 'Doppler',
    operation: OPERATION,
    remediation: REMEDIATION,
  })

  const parsed = responseSchema.safeParse(body)

  if (!parsed.success) {
    throw requestFailure(OPERATION, 'the Doppler response has an unexpected shape', REMEDIATION)
  }

  return Object.fromEntries(
    Object.entries(parsed.data.secrets).map(([key, secret]) => {
      return [key, secret.computed ?? '']
    }),
  )
}
