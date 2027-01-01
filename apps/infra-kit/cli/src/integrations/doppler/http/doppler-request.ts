import { OperationError } from 'src/lib/errors/operation-error'

export const DOPPLER_API_BASE = 'https://api.doppler.com'

export const DEFAULT_TIMEOUT_MS = 20_000

/** No cause and no response text: either could carry a token or a secret into the log. */
export const requestFailure = (operation: string, reason: string, remediation: string): OperationError => {
  return new OperationError(undefined, { operation, remediation, stderrExcerpt: reason })
}

interface RequestJsonOptions {
  url: string
  init: RequestInit
  timeoutMs: number
  /** Who is asked, for the failure text, e.g. `Doppler`. */
  party: string
  operation: string
  remediation: string
}

/**
 * One HTTPS request whose failures say what happened and nothing else: the status code, a timeout or
 * "not JSON", never the response body or the request's credentials.
 */
export const requestJson = async (options: RequestJsonOptions): Promise<unknown> => {
  const { url, init, timeoutMs, party, operation, remediation } = options

  const fail = (reason: string): OperationError => {
    return requestFailure(operation, reason, remediation)
  }

  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) }).catch((error: unknown) => {
    const timedOut = error instanceof Error && error.name === 'TimeoutError'

    throw fail(timedOut ? `${party} did not answer within ${timeoutMs} ms` : `the request to ${party} failed`)
  })

  if (!response.ok) throw fail(`${party} answered HTTP ${response.status}`)

  return response.json().catch(() => {
    throw fail(`the ${party} response is not JSON`)
  })
}
