import http from 'node:http'
import type { AddressInfo } from 'node:net'

type Reply = { status: number; body: string } | 'hang'

export interface DopplerTestServer {
  url: string
  /** The `authorization` header and path of every request, in order. */
  requests: { authorization: string | undefined; path: string | undefined }[]
  close: () => Promise<void>
}

/**
 * A real loopback HTTP server standing in for api.doppler.com: the fetch code under test runs
 * unmodified, where an injected fetch fake would also replace the part that can be wrong.
 */
export const startDopplerTestServer = async (reply: Reply): Promise<DopplerTestServer> => {
  const requests: DopplerTestServer['requests'] = []

  const server = http.createServer((request, response) => {
    requests.push({ authorization: request.headers.authorization, path: request.url })

    if (reply === 'hang') return

    response.writeHead(reply.status, { 'content-type': 'application/json' })
    response.end(reply.body)
  })

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve)
  })

  const { port } = server.address() as AddressInfo

  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: async () => {
      server.closeAllConnections()

      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve()
        })
      })
    },
  }
}

/** The Doppler `/v3/configs/config/secrets` body for a flat key-to-value map; `null` stays null. */
export const dopplerBody = (values: Record<string, string | null>): string => {
  return JSON.stringify({
    secrets: Object.fromEntries(
      Object.entries(values).map(([key, value]) => {
        return [key, { raw: value, computed: value, computedVisibility: 'masked' }]
      }),
    ),
  })
}
