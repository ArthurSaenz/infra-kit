import { z } from 'zod'

import { DEFAULT_TIMEOUT_MS, DOPPLER_API_BASE, requestFailure, requestJson } from './doppler-request'

const OPERATION = 'sign in to Doppler with OIDC'

interface GithubIdTokenOptions {
  env: Record<string, string | undefined>
  timeoutMs?: number
}

/**
 * The job's GitHub OIDC token, with the default audience, as @actions/core's getIDToken reads it:
 * https://docs.github.com/en/actions/security-for-github-actions/security-hardening-your-deployments/about-security-hardening-with-openid-connect#updating-your-actions-for-oidc
 *
 * @example
 * await githubIdToken({ env: process.env }) // 'eyJ…'
 */
export const githubIdToken = async (options: GithubIdTokenOptions): Promise<string> => {
  const { env, timeoutMs = DEFAULT_TIMEOUT_MS } = options
  const url = env.ACTIONS_ID_TOKEN_REQUEST_URL ?? ''
  const requestToken = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN ?? ''
  const remediation = 'give the job `permissions: id-token: write`'

  if (url === '' || requestToken === '') {
    throw requestFailure(OPERATION, 'this job has no GitHub OIDC token to request', remediation)
  }

  const body = await requestJson({
    url,
    init: { headers: { authorization: `Bearer ${requestToken}`, accept: 'application/json' } },
    timeoutMs,
    party: 'GitHub',
    operation: OPERATION,
    remediation,
  })

  const parsed = z.object({ value: z.string().min(1) }).safeParse(body)

  if (!parsed.success) throw requestFailure(OPERATION, 'the GitHub response holds no OIDC token', remediation)

  return parsed.data.value
}

interface DopplerOidcTokenOptions {
  /** The Service Account Identity id. A configuration value, not a secret. */
  identity: string
  idToken: string
  apiBase?: string
  timeoutMs?: number
}

/**
 * Exchange a GitHub OIDC token for a short-lived Doppler service-account token, as the action does:
 * https://github.com/DopplerHQ/secrets-fetch-action/blob/451892f16195f9ac360e1a5bcbf0b5fd0e957534/doppler.js#L134-L184
 *
 * @example
 * await dopplerOidcToken({ identity, idToken }) // 'dp.said.…'
 */
export const dopplerOidcToken = async (options: DopplerOidcTokenOptions): Promise<string> => {
  const { identity, idToken, apiBase = DOPPLER_API_BASE, timeoutMs = DEFAULT_TIMEOUT_MS } = options
  const remediation = "check the identity id and that its audience and subject claims match this job's token"

  const body = await requestJson({
    url: `${apiBase}/v3/auth/oidc`,
    init: {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ identity, token: idToken }),
    },
    timeoutMs,
    party: 'Doppler',
    operation: OPERATION,
    remediation,
  })

  const parsed = z.object({ token: z.string().min(1) }).safeParse(body)

  if (!parsed.success) throw requestFailure(OPERATION, 'the Doppler response holds no token', remediation)

  return parsed.data.token
}
