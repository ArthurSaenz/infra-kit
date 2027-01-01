import http from 'node:http'

import { connectPinned } from './identity'
import type { MachineIdentity } from './identity'

export const HEALTH_PATH = '/v1/health'

export interface DaemonHealth {
  version: string
  /** SHA-256 of the running bundle: what proves that a restart brought up the new code. */
  bundle: string
  pid: number
  uptimeSeconds: number
}

const parseHealth = (body: string): DaemonHealth => {
  const { version, bundle, pid, uptimeSeconds } = JSON.parse(body) as Partial<DaemonHealth>

  if (
    typeof version !== 'string' ||
    typeof bundle !== 'string' ||
    typeof pid !== 'number' ||
    typeof uptimeSeconds !== 'number'
  ) {
    throw new TypeError('the daemon sent an unknown health document')
  }

  return { version, bundle, pid, uptimeSeconds }
}

export interface RequestHealthInput {
  identity: MachineIdentity
  port: number
  timeoutMs: number
}

/** Ask the daemon on this machine for its health. Rejects with the reason when it does not answer in time. */
export const requestHealth = async ({ identity, port, timeoutMs }: RequestHealthInput): Promise<DaemonHealth> => {
  const signal = AbortSignal.timeout(timeoutMs)
  const socket = await connectPinned({ identity, port, signal })

  return new Promise((resolve, reject) => {
    const request = http.request({
      path: HEALTH_PATH,
      headers: { connection: 'close' },
      createConnection: () => {
        return socket
      },
    })

    request.once('error', reject)

    request.once('response', (response) => {
      let body = ''

      response.setEncoding('utf8')

      response.on('data', (chunk: string) => {
        body += chunk
      })

      response.once('error', reject)

      response.once('end', () => {
        try {
          if (response.statusCode !== 200) throw new Error(`the daemon answered ${String(response.statusCode)}`)

          resolve(parseHealth(body))
        } catch (error) {
          reject(error instanceof Error ? error : new Error(String(error)))
        }
      })
    })

    request.end()
  })
}
