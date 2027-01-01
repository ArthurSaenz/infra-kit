import { Buffer } from 'node:buffer'
import fs from 'node:fs'
import https from 'node:https'
import type { RequestOptions } from 'node:https'
import net from 'node:net'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import tls from 'node:tls'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { requestHealth } from '../health'
import type { DaemonHealth } from '../health'
import { startMachineServer } from '../http-server'
import type { MachineServerHandle } from '../http-server'
import { ensureIdentity } from '../identity'
import type { MachineIdentity } from '../identity'

const HEALTH: DaemonHealth = { version: '1.2.3', bundle: 'abc', pid: 7, uptimeSeconds: 9 }

let root = ''
let own: MachineIdentity
let stranger: MachineIdentity
let server: MachineServerHandle
const onRefused = vi.fn()

interface Answer {
  status: number | undefined
  body: string
}

/** A plain Node client: what any other program on the machine can send. */
const send = (options: RequestOptions, body?: Buffer): Promise<Answer> => {
  return new Promise((resolve, reject) => {
    // eslint-disable-next-line sonarjs/unverified-certificate, sonarjs/unverified-hostname -- a caller that checks nothing is the point
    const request = https.request(
      { host: '127.0.0.1', port: server.port, path: '/v1/health', rejectUnauthorized: false, agent: false, ...options },
      (response) => {
        let text = ''

        response.on('data', (chunk: Buffer) => {
          text += chunk.toString('utf8')
        })

        response.on('end', () => {
          resolve({ status: response.statusCode, body: text })
        })
      },
    )

    request.on('error', reject)
    request.end(body)
  })
}

const asSelf = (): RequestOptions => {
  return { key: own.key, cert: own.cert }
}

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ik-http-'))
  own = await ensureIdentity(path.join(root, 'own'))
  stranger = await ensureIdentity(path.join(root, 'stranger'))
})

beforeEach(async () => {
  onRefused.mockClear()

  server = await startMachineServer({
    identity: own,
    port: 0,
    health: () => {
      return HEALTH
    },
    onRefused,
  })
})

afterEach(async () => {
  await server.close()
})

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

describe('/v1/health', () => {
  it('answers the machine’s own certificate', async () => {
    expect(await requestHealth({ identity: own, port: server.port, timeoutMs: 5000 })).toEqual(HEALTH)
    expect(onRefused).not.toHaveBeenCalled()
  })

  it('refuses a caller without a certificate and one with another, and tells them nothing', async () => {
    expect(await send({})).toEqual({ status: 403, body: '' })
    expect(await send({ key: stranger.key, cert: stranger.cert })).toEqual({ status: 403, body: '' })
    expect(await send({ headers: { 'Tailscale-User-Login': 'owner@example.com' } })).toEqual({ status: 403, body: '' })
    expect(onRefused).toHaveBeenCalledTimes(3)
  })

  it('refuses a protocol below TLS 1.3', async () => {
    await expect(send({ ...asSelf(), maxVersion: 'TLSv1.2' })).rejects.toThrow()
  })

  it('makes every connection prove the key again', async () => {
    const connect = (session?: Buffer): Promise<{ reused: boolean; session: Buffer | undefined }> => {
      return new Promise((resolve, reject) => {
        const socket = tls.connect({
          key: own.key,
          cert: own.cert,
          host: '127.0.0.1',
          port: server.port,
          rejectUnauthorized: false,
          session,
        })

        let latest: Buffer | undefined
        let reused = false

        socket.on('session', (issued: Buffer) => {
          latest = issued
        })

        socket.on('error', reject)

        socket.on('secureConnect', () => {
          reused = socket.isSessionReused()
          socket.write('GET /v1/health HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n')
        })

        socket.on('data', () => {})

        socket.on('close', () => {
          resolve({ reused, session: latest })
        })
      })
    }

    const first = await connect()

    expect(first.session, 'without a session to offer, this test proves nothing').toBeDefined()
    expect((await connect(first.session)).reused).toBe(false)
  })
})

describe('the rest of the API', () => {
  it('has no other path and no other method', async () => {
    expect((await send({ ...asSelf(), path: '/' })).status).toBe(404)
    expect((await send({ ...asSelf(), method: 'POST' }, Buffer.from('{}'))).status).toBe(405)
  })

  it('stops reading a body that is too large', async () => {
    const answer = await send({ ...asSelf(), method: 'POST' }, Buffer.alloc(65 * 1024))

    expect(answer.status).toBe(413)
  })

  it('reports a taken port instead of starting', async () => {
    const second = startMachineServer({
      identity: own,
      port: server.port,
      health: () => {
        return HEALTH
      },
      onRefused,
    })

    await expect(second).rejects.toThrow('EADDRINUSE')
  })
})

describe('requestHealth', () => {
  it('refuses a server that holds another key, before it sends the request', async () => {
    await expect(requestHealth({ identity: stranger, port: server.port, timeoutMs: 5000 })).rejects.toThrow(
      'another program answers',
    )

    expect(onRefused).not.toHaveBeenCalled()
  })

  it('gives up on a server that accepts and says nothing', async () => {
    const sockets: net.Socket[] = []

    const mute = net.createServer((socket) => {
      socket.on('error', () => {})
      sockets.push(socket)
    })

    await new Promise<void>((resolve) => {
      mute.listen(0, '127.0.0.1', resolve)
    })

    try {
      const { port } = mute.address() as AddressInfo

      await expect(requestHealth({ identity: own, port, timeoutMs: 200 })).rejects.toThrow('no answer')
    } finally {
      for (const socket of sockets) socket.destroy()
      mute.close()
    }
  })
})
