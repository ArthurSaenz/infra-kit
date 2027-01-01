import { Buffer } from 'node:buffer'
import http from 'node:http'
import type { AddressInfo } from 'node:net'

type Reply = { status: number; body: string } | 'hang'

interface SeenRequest {
  method: string | undefined
  authorization: string | undefined
  /** Path with its query string. */
  path: string | undefined
  body: string
}

export interface DopplerTestServer {
  url: string
  /** Every request, in order. */
  requests: SeenRequest[]
  close: () => Promise<void>
}

/**
 * A real loopback HTTP server standing in for api.doppler.com: the fetch code under test runs
 * unmodified, where an injected fetch fake would also replace the part that can be wrong.
 */
export const startDopplerTestServer = async (
  reply: Reply | ((request: SeenRequest) => Reply),
): Promise<DopplerTestServer> => {
  const requests: SeenRequest[] = []

  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = []

    request.on('data', (chunk: Buffer) => {
      chunks.push(chunk)
    })

    request.on('end', () => {
      const seen: SeenRequest = {
        method: request.method,
        authorization: request.headers.authorization,
        path: request.url,
        body: Buffer.concat(chunks).toString('utf-8'),
      }

      requests.push(seen)

      const answer = typeof reply === 'function' ? reply(seen) : reply

      if (answer === 'hang') return

      response.writeHead(answer.status, { 'content-type': 'application/json' })
      response.end(answer.body)
    })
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
