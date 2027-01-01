import { Buffer } from 'node:buffer'
import { afterEach, describe, expect, it } from 'vitest'

import { fetchDopplerConfig } from '../fetch-doppler-config'
import { dopplerBody, startDopplerTestServer } from './doppler-test-server'
import type { DopplerTestServer } from './doppler-test-server'

const TOKEN = 'dp.st.arthur.TOKEN-VALUE-4d2e'
const target = { project: 'hulyo', config: 'arthur' }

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

describe('fetchDopplerConfig', () => {
  it('reads the computed values with the token as a Basic user name', async () => {
    server = await startDopplerTestServer({
      status: 200,
      body: dopplerBody({ DOPPLER_PROJECT: 'hulyo', DOPPLER_CONFIG: 'arthur', AWS_REGION: 'eu-west-1', EMPTY: null }),
    })

    const credential = Buffer.from(`${TOKEN}:`).toString('base64')
    const config = await fetchDopplerConfig({ token: TOKEN, target, apiBase: server.url })

    expect(config).toEqual({
      DOPPLER_PROJECT: 'hulyo',
      DOPPLER_CONFIG: 'arthur',
      AWS_REGION: 'eu-west-1',
      EMPTY: '',
    })

    expect(server.requests).toEqual([
      { method: 'GET', authorization: `Basic ${credential}`, path: '/v3/configs/config/secrets', body: '' },
    ])
  })

  it('names the project and config with a token that can read many configs', async () => {
    server = await startDopplerTestServer({ status: 200, body: dopplerBody({ AWS_REGION: 'eu-west-1' }) })

    for (const token of ['dp.said.short-lived', 'dp.sa.account', 'dp.pt.personal']) {
      await fetchDopplerConfig({ token, target, apiBase: server.url })
    }

    expect(
      server.requests.map((request) => {
        return request.path
      }),
    ).toEqual(Array.from({ length: 3 }).fill('/v3/configs/config/secrets?project=hulyo&config=arthur'))
  })

  it('reports the status of a refused token, and neither the token nor the body', async () => {
    server = await startDopplerTestServer({ status: 401, body: '{"messages":["BODY-TEXT-77aa invalid token"]}' })

    const failure = await failureOf(fetchDopplerConfig({ token: TOKEN, target, apiBase: server.url }))

    expect(failure).toContain('Doppler answered HTTP 401')
    expect(failure).not.toContain('TOKEN-VALUE-4d2e')
    expect(failure).not.toContain('BODY-TEXT-77aa')
  })

  it('refuses a body that is not JSON without echoing it', async () => {
    server = await startDopplerTestServer({ status: 200, body: 'BODY-TEXT-77aa <html>' })

    const failure = await failureOf(fetchDopplerConfig({ token: TOKEN, target, apiBase: server.url }))

    expect(failure).toContain('the Doppler response is not JSON')
    expect(failure).not.toContain('BODY-TEXT-77aa')
    expect(failure).not.toContain('TOKEN-VALUE-4d2e')
  })

  it('refuses JSON of another shape without echoing it', async () => {
    server = await startDopplerTestServer({ status: 200, body: '{"AWS_REGION":"BODY-TEXT-77aa"}' })

    const failure = await failureOf(fetchDopplerConfig({ token: TOKEN, target, apiBase: server.url }))

    expect(failure).toContain('unexpected shape')
    expect(failure).not.toContain('BODY-TEXT-77aa')
  })

  it('gives up on a server that never answers', async () => {
    server = await startDopplerTestServer('hang')

    const started = Date.now()
    const failure = await failureOf(fetchDopplerConfig({ token: TOKEN, target, apiBase: server.url, timeoutMs: 200 }))

    expect(failure).toContain('Doppler did not answer within 200 ms')
    expect(Date.now() - started).toBeLessThan(5000)
    expect(server.requests).toHaveLength(1)
  })

  it('reports an unreachable host without the token', async () => {
    server = await startDopplerTestServer({ status: 200, body: '{}' })

    const { url } = server

    await server.close()
    server = undefined

    const failure = await failureOf(fetchDopplerConfig({ token: TOKEN, target, apiBase: url }))

    expect(failure).toContain('the request to Doppler failed')
    expect(failure).not.toContain('TOKEN-VALUE-4d2e')
  })
})
