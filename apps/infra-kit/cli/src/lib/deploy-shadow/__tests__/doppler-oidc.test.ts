import { afterEach, describe, expect, it } from 'vitest'

import { dopplerOidcToken, githubIdToken } from '../doppler-oidc'
import { startDopplerTestServer } from './doppler-test-server'
import type { DopplerTestServer } from './doppler-test-server'

const REQUEST_TOKEN = 'RUNNER-REQUEST-TOKEN-1a2b'
const ID_TOKEN = 'eyJ.GITHUB-ID-TOKEN-3c4d.sig'
const DOPPLER_TOKEN = 'dp.said.SHORT-LIVED-5e6f'

let server: DopplerTestServer | undefined

afterEach(async () => {
  await server?.close()
  server = undefined
})

const failureOf = async (run: Promise<unknown>): Promise<string> => {
  const error = await run.then(
    () => {
      throw new Error('expected a rejection')
    },
    (caught: unknown) => {
      return caught
    },
  )

  return `${String(error)} ${JSON.stringify(error, Object.getOwnPropertyNames(error as object))}`
}

describe('githubIdToken', () => {
  it('asks the runner for the job token with the request token as a bearer', async () => {
    server = await startDopplerTestServer({ status: 200, body: JSON.stringify({ value: ID_TOKEN }) })

    const token = await githubIdToken({
      env: {
        ACTIONS_ID_TOKEN_REQUEST_URL: `${server.url}/idtoken?api-version=2.0`,
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: REQUEST_TOKEN,
      },
    })

    expect(token).toBe(ID_TOKEN)

    expect(server.requests).toEqual([
      { method: 'GET', authorization: `Bearer ${REQUEST_TOKEN}`, path: '/idtoken?api-version=2.0', body: '' },
    ])
  })

  it('names the missing permission when the job has no OIDC token to request', async () => {
    const failure = await failureOf(githubIdToken({ env: {} }))

    expect(failure).toContain('this job has no GitHub OIDC token to request')
    expect(failure).toContain('id-token: write')
  })

  it('reports a refusal without the request token', async () => {
    server = await startDopplerTestServer({ status: 403, body: '{"message":"BODY-TEXT-77aa"}' })

    const failure = await failureOf(
      githubIdToken({
        env: { ACTIONS_ID_TOKEN_REQUEST_URL: server.url, ACTIONS_ID_TOKEN_REQUEST_TOKEN: REQUEST_TOKEN },
      }),
    )

    expect(failure).toContain('GitHub answered HTTP 403')
    expect(failure).not.toContain('RUNNER-REQUEST-TOKEN-1a2b')
    expect(failure).not.toContain('BODY-TEXT-77aa')
  })

  it('refuses a response without a token value', async () => {
    server = await startDopplerTestServer({ status: 200, body: '{"value":""}' })

    const failure = await failureOf(
      githubIdToken({
        env: { ACTIONS_ID_TOKEN_REQUEST_URL: server.url, ACTIONS_ID_TOKEN_REQUEST_TOKEN: REQUEST_TOKEN },
      }),
    )

    expect(failure).toContain('the GitHub response holds no OIDC token')
  })
})

describe('dopplerOidcToken', () => {
  it('posts the identity and the GitHub token, and returns the short-lived token', async () => {
    server = await startDopplerTestServer({ status: 200, body: JSON.stringify({ token: DOPPLER_TOKEN }) })

    const token = await dopplerOidcToken({ identity: 'identity-uuid', idToken: ID_TOKEN, apiBase: server.url })

    expect(token).toBe(DOPPLER_TOKEN)

    expect(server.requests).toEqual([
      {
        method: 'POST',
        authorization: undefined,
        path: '/v3/auth/oidc',
        body: JSON.stringify({ identity: 'identity-uuid', token: ID_TOKEN }),
      },
    ])
  })

  it('reports a refused identity without the GitHub token or the body', async () => {
    server = await startDopplerTestServer({ status: 401, body: '{"messages":["BODY-TEXT-77aa claim mismatch"]}' })

    const failure = await failureOf(
      dopplerOidcToken({ identity: 'identity-uuid', idToken: ID_TOKEN, apiBase: server.url }),
    )

    expect(failure).toContain('Doppler answered HTTP 401')
    expect(failure).toContain('audience and subject claims')
    expect(failure).not.toContain('GITHUB-ID-TOKEN-3c4d')
    expect(failure).not.toContain('BODY-TEXT-77aa')
  })

  it('refuses a response without a token', async () => {
    server = await startDopplerTestServer({ status: 200, body: '{}' })

    const failure = await failureOf(
      dopplerOidcToken({ identity: 'identity-uuid', idToken: ID_TOKEN, apiBase: server.url }),
    )

    expect(failure).toContain('the Doppler response holds no token')
  })
})
