import { Buffer } from 'node:buffer'
import type { IncomingMessage, ServerResponse } from 'node:http'
import https from 'node:https'
import type { AddressInfo } from 'node:net'
import type { TLSSocket } from 'node:tls'

import { HEALTH_PATH } from './health'
import type { DaemonHealth } from './health'
import { LOOPBACK, peerFingerprint, pinnedServerOptions } from './identity'
import type { MachineIdentity } from './identity'

const BODY_MAX_BYTES = 64 * 1024

export interface MachineServerOptions {
  identity: MachineIdentity
  /** 0 takes a free port. */
  port: number
  health: () => DaemonHealth
  /** A caller that did not prove this machine's key was turned away. */
  onRefused: () => void
}

export interface MachineServerHandle {
  port: number
  close: () => Promise<void>
}

const send = (res: ServerResponse, status: number, body: object | null = null): void => {
  res.statusCode = status
  if (body !== null) res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.end(body === null ? undefined : JSON.stringify(body))
}

/** Read the request to its end; false once it is larger than {@link BODY_MAX_BYTES} or breaks off. */
const acceptsBody = (req: IncomingMessage): Promise<boolean> => {
  return new Promise((resolve) => {
    let size = 0

    req.on('data', (chunk: Buffer) => {
      size += Buffer.byteLength(chunk)
      if (size <= BODY_MAX_BYTES) return

      req.pause()
      resolve(false)
    })

    req.once('end', () => {
      resolve(true)
    })

    req.once('close', () => {
      resolve(false)
    })
  })
}

const handle = async (req: IncomingMessage, res: ServerResponse, options: MachineServerOptions): Promise<void> => {
  res.setHeader('Cache-Control', 'no-store')

  // Checked per request, not per connection, and before anything of the request is read.
  if (peerFingerprint(req.socket as TLSSocket) !== options.identity.fingerprint) {
    options.onRefused()
    res.setHeader('Connection', 'close')
    send(res, 403)

    return
  }

  if (!(await acceptsBody(req))) {
    res.setHeader('Connection', 'close')
    send(res, 413)

    return
  }

  if (req.url !== HEALTH_PATH) {
    send(res, 404)
  } else if (req.method === 'GET') {
    send(res, 200, options.health())
  } else {
    res.setHeader('Allow', 'GET')
    send(res, 405)
  }
}

/** The daemon's API on loopback, over the mutual TLS of `identity.ts`. Rejects when the port is taken. */
export const startMachineServer = async (options: MachineServerOptions): Promise<MachineServerHandle> => {
  const server = https.createServer(pinnedServerOptions(options.identity), (req, res) => {
    handle(req, res, options).catch(() => {
      if (!res.headersSent) send(res, 500)
    })
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)

    server.listen(options.port, LOOPBACK, () => {
      server.off('error', reject)
      resolve()
    })
  })

  return {
    port: (server.address() as AddressInfo).port,
    close: () => {
      return new Promise<void>((resolve) => {
        server.close(() => {
          resolve()
        })

        server.closeAllConnections()
      })
    },
  }
}
