import { Buffer } from 'node:buffer'
import * as fs from 'node:fs'
import * as http from 'node:http'
import type { IncomingMessage, RequestListener, Server, ServerResponse } from 'node:http'
import * as net from 'node:net'
import type { AddressInfo } from 'node:net'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ServerlessLocalRun } from 'src/dev/serverless-local-run'

import { canBind, getFreePort } from './fixtures'

/**
 * @fileoverview
 * The emulator in forwarding mode over real sockets: which requests reach the Web Function, and that they arrive
 * and return unchanged. The upstream is a bare `node:http` server, so nothing normalises what it receives.
 */

const YML = `
functions:
  ping: { handler: dist/h.run, events: [{ http: { method: get, path: ping } }] }
  user: { handler: dist/h.run, events: [{ http: { method: get, path: 'u/{id}' } }] }
  userWrite: { handler: dist/h.run, events: [{ http: { method: post, path: 'u/{userId}' } }] }
  special: { handler: dist/h.run, events: [{ http: { method: post, path: u/special } }] }
  options: { handler: dist/h.run, events: [{ http: { method: options, path: opt } }] }
  proxy: { handler: dist/h.run, events: [{ http: { method: any, path: 'pb/{proxy+}' } }] }
  any: { handler: dist/h.run, events: [{ http: { method: any, path: both } }] }
  get: { handler: dist/h.explicit, events: [{ http: { method: get, path: both } }] }
`

const HANDLER = `
const answer = (from) => async (event) => ({
  statusCode: 200,
  body: JSON.stringify({ from, method: event.httpMethod, params: event.pathParameters, path: event.path }),
})
export const run = answer('lambda')
export const explicit = answer('explicit')
`

interface Seen {
  method: string | undefined
  url: string | undefined
  rawHeaders: string[]
  body: Buffer
}

interface Reply {
  status: number | undefined
  headers: http.IncomingHttpHeaders
  body: string
}

let dir = ''
let upstream: Server
let respond: RequestListener
let seen: Seen[] = []
let emulator: ServerlessLocalRun
let port = 0
const logged: string[] = []

const listen = async (server: Server): Promise<number> => {
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve)
  })

  return (server.address() as AddressInfo).port
}

const record = (req: IncomingMessage, res: ServerResponse): void => {
  const chunks: Buffer[] = []

  req.on('data', (chunk: Buffer) => {
    chunks.push(chunk)
  })

  req.on('end', () => {
    seen.push({ method: req.method, url: req.url, rawHeaders: req.rawHeaders, body: Buffer.concat(chunks) })
    respond(req, res)
  })
}

const send = (
  method: string,
  url: string,
  headers: http.OutgoingHttpHeaders | string[] = {},
  body?: Buffer | string,
): Promise<Reply> => {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: url, headers, agent: false }, (res) => {
      let text = ''

      res.on('data', (chunk) => {
        text += String(chunk)
      })

      res.on('end', () => {
        resolve({ status: res.statusCode, headers: res.headers, body: text })
      })
    })

    req.on('error', reject)
    req.end(body)
  })
}

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ik-forward-'))
  fs.mkdirSync(path.join(dir, 'dist'))
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}')
  fs.writeFileSync(path.join(dir, 'serverless.yml'), YML)
  fs.writeFileSync(path.join(dir, 'dist', 'h.js'), HANDLER)

  seen = []
  logged.length = 0

  respond = (_req, res) => {
    res.end('web')
  }

  upstream = http.createServer(record)

  emulator = new ServerlessLocalRun({
    controllersPath: dir,
    prefixUrl: '/api/v1',
    forwardPort: await listen(upstream),
    onRequestLog: ({ method, path: url, status }) => {
      logged.push(`${method} ${url} ${status}`)
    },
  })

  port = await emulator.start()
})

afterEach(async () => {
  await emulator.close()
  upstream.closeAllConnections()
  upstream.close()
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('who answers', () => {
  it.each([
    ['GET', '/api/v1/ping'],
    ['GET', '/api/v1/u/special'],
    ['GET', `/api/v1/u/${'x'.repeat(150)}`],
    ['POST', '/api/v1/u/7'],
    ['DELETE', '/api/v1/both'],
  ])('a Lambda answers %s %s', async (method, url) => {
    expect(JSON.parse((await send(method, url)).body)).toMatchObject({ from: 'lambda', method })
    expect(seen).toEqual([])
  })

  it.each([
    ['GET', '/'],
    ['GET', '/__health'],
    ['HEAD', '/api/v1/ping'],
    ['POST', '/api/v1/ping'],
    ['GET', '/api/v1/u/'],
    ['GET', '/api/v1/pb/'],
    ['PROPFIND', '/api/v1/ping'],
  ])('the Web Function answers %s %s', async (method, url) => {
    expect((await send(method, url)).status).toBe(200)
    expect(seen).toMatchObject([{ method, url }])
  })

  it('gives a greedy route the real method, path and rest of the path', async () => {
    for (const method of ['GET', 'POST']) {
      expect(JSON.parse((await send(method, '/api/v1/pb/a/b?q=1')).body)).toEqual({
        from: 'lambda',
        method,
        params: { proxy: 'a/b' },
        path: '/api/v1/pb/a/b',
      })
    }
  })

  it('lets an explicit method win over any on the same path', async () => {
    expect(JSON.parse((await send('GET', '/api/v1/both')).body)).toMatchObject({ from: 'explicit' })
  })

  it('refuses a WebSocket upgrade with 501', async () => {
    const reply = await send('GET', '/ws', { connection: 'Upgrade', upgrade: 'websocket' })

    expect(reply.status).toBe(501)
    expect(seen).toEqual([])
  })
})

describe('preflight', () => {
  const preflight = (url: string, wanted?: string): Promise<Reply> => {
    return send('OPTIONS', url, wanted === undefined ? {} : { 'access-control-request-method': wanted })
  }

  it.each([
    ['/api/v1/opt', undefined],
    ['/api/v1/both', undefined],
    ['/api/v1/ping', 'GET'],
    // `POST /u/special` exists, but GET on this URL belongs to `GET /u/{id}`.
    ['/api/v1/u/special', 'GET'],
    ['/api/v1/pb/a/b', 'DELETE'],
  ])('the emulator answers for its own route: %s, %s', async (url, wanted) => {
    const reply = await preflight(url, wanted)

    expect(reply.status).toBe(204)
    expect(reply.headers['access-control-allow-origin']).toBe('*')
    expect(seen).toEqual([])
  })

  it.each([
    ['/api/v1/ping', undefined],
    ['/api/v1/ping', 'POST'],
    ['/api/v1/ping', 'FOO'],
    ['/api/v1/ping', 'get'],
    ['/web', 'GET'],
  ])('the Web Function answers the rest, with no CORS header of ours: %s, %s', async (url, wanted) => {
    const reply = await preflight(url, wanted)

    expect(reply.body).toBe('web')
    expect(reply.headers).not.toHaveProperty('access-control-allow-origin')
    expect(seen).toMatchObject([{ method: 'OPTIONS', url }])
  })

  it('logs the preflight and not the question to the router', async () => {
    await preflight('/api/v1/ping', 'GET')

    expect(logged).toEqual(['OPTIONS /api/v1/ping 204'])
  })

  it('does not take a client header for that question', async () => {
    const reply = await send('GET', '/api/v1/ping', { 'x-infra-kit-route-probe': 'guess' })

    expect(JSON.parse(reply.body)).toMatchObject({ from: 'lambda' })
  })
})

describe('pass-through', () => {
  it('keeps the query, Host and duplicate headers, and drops the hop-by-hop ones', async () => {
    await send('GET', '/x?a=1&a=2&b=%20', [
      'Host',
      'local.app.localhost',
      'X-Two',
      '1',
      'X-Two',
      '2',
      'X-Hop',
      'gone',
      'Connection',
      'X-Hop',
    ])

    const [request] = seen

    expect(request!.url).toBe('/x?a=1&a=2&b=%20')

    expect(request!.rawHeaders.join('|')).toContain('Host|local.app.localhost|X-Two|1|X-Two|2')
    expect(request!.rawHeaders).not.toContain('X-Hop')
  })

  it.each([
    ['binary', 'application/x-thing', Buffer.from([0, 255, 10, 13, 128])],
    ['invalid JSON', 'application/json', Buffer.from('{ nope')],
    ['over 1 MB', 'application/json', Buffer.alloc(3_000_000, 'a')],
  ])('keeps the body bytes: %s', async (_label, type, body) => {
    await send('POST', '/x', { 'content-type': type, 'content-length': body.length }, body)

    expect(seen[0]!.body.equals(body)).toBe(true)
  })

  it('keeps the body of a chunked DELETE, and adds none to a POST without one', async () => {
    await send('DELETE', '/x', { 'transfer-encoding': 'chunked' }, 'gone')

    // Node's own client would add a chunked body, so this request is written by hand.
    await new Promise((resolve) => {
      net
        .connect(port, '127.0.0.1')
        .on('close', resolve)
        .resume()
        .write('POST /x HTTP/1.1\r\nHost: h\r\nConnection: close\r\n\r\n')
    })

    expect(String(seen[0]!.body)).toBe('gone')
    expect(seen[1]!.body).toHaveLength(0)
    expect(seen[1]!.rawHeaders).not.toContain('Transfer-Encoding')
  })

  it('returns the status and both Set-Cookie values', async () => {
    respond = (_req, res) => {
      res.writeHead(418, { 'Set-Cookie': ['a=1', 'b=2'], 'X-Web': 'yes' })
      res.end('tea')
    }

    const reply = await send('GET', '/x')

    expect(reply).toMatchObject({ status: 418, body: 'tea' })
    expect(reply.headers['set-cookie']).toEqual(['a=1', 'b=2'])
    expect(reply.headers['x-web']).toBe('yes')
    expect(logged).toEqual(['GET /x 418'])
  })

  it('delivers stream headers and the first event before the stream ends, and ends upstream with the client', async () => {
    const upstreamClosed = vi.fn()

    respond = (_req, res) => {
      res.on('close', upstreamClosed)
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.flushHeaders()

      setTimeout(() => {
        res.write('data: 1\n\n')
      }, 50)
    }

    const client = http.get({ host: '127.0.0.1', port, path: '/events', agent: false })

    client.on('error', () => {})

    const response = await new Promise<IncomingMessage>((resolve) => {
      client.on('response', resolve)
    })

    const first = await new Promise((resolve) => {
      response.once('data', (chunk) => {
        resolve(String(chunk))
      })
    })

    expect(first).toBe('data: 1\n\n')
    expect(upstreamClosed).not.toHaveBeenCalled()

    client.destroy()

    await vi.waitFor(() => {
      expect(upstreamClosed).toHaveBeenCalled()
    })
  })

  it('does not wait for an open stream on close', async () => {
    respond = (_req, res) => {
      res.writeHead(200)
      res.flushHeaders()
    }

    const client = http.get({ host: '127.0.0.1', port, path: '/events', agent: false })

    client.on('error', () => {})

    await new Promise((resolve) => {
      client.on('response', resolve)
    })

    await expect(emulator.close()).resolves.toBeUndefined()
  })
})

describe('a Web Function that fails', () => {
  it('passes an answer given before the end of a large upload, and keeps the connection usable', async () => {
    upstream.removeAllListeners('request')

    upstream.on('request', (_req, res) => {
      res.writeHead(401)
      res.end('no')
    })

    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 })

    const post = (size: number): Promise<number | undefined> => {
      return new Promise((resolve, reject) => {
        const req = http.request(
          { host: '127.0.0.1', port, method: 'POST', path: '/x', agent, headers: { 'content-length': size } },
          (res) => {
            res.resume()

            res.on('end', () => {
              resolve(res.statusCode)
            })
          },
        )

        req.on('error', reject)
        req.end(Buffer.alloc(size))
      })
    }

    try {
      // A reset can overtake the answer, which gives 502. A hang is the defect.
      expect([401, 502]).toContain(await post(5_000_000))
      expect(await post(2)).toBe(401)
    } finally {
      agent.destroy()
    }
  })

  it.each([
    ['an impossible status', 'HTTP/1.1 099 Odd\r\nContent-Length: 0\r\n\r\n'],
    ['an invalid reason phrase', 'HTTP/1.1 200 a\u0001b\r\nContent-Length: 0\r\n\r\n'],
    ['an unasked protocol switch', 'HTTP/1.1 101 Switching\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n'],
  ])('gives 502 for %s', async (_label, raw) => {
    upstream.removeAllListeners('request')

    upstream.on('request', (req: IncomingMessage) => {
      req.socket.end(raw)
    })

    expect((await send('GET', '/x')).status).toBe(502)
  })

  it('gives 502 when nothing listens', async () => {
    upstream.closeAllConnections()
    upstream.close()

    expect((await send('GET', '/__health')).status).toBe(502)
    expect((await send('POST', '/x', { 'content-length': 2 }, 'ab')).status).toBe(502)
  })

  it('cuts the client off when the answer breaks in the middle', async () => {
    respond = (_req, res) => {
      res.writeHead(200, { 'content-length': 100 })
      res.write('part')

      setTimeout(() => {
        res.destroy()
      }, 20)
    }

    const broken = await new Promise((resolve) => {
      http.get({ host: '127.0.0.1', port, path: '/x', agent: false }, (res) => {
        res.resume()

        res.on('error', () => {
          resolve('broken')
        })

        res.on('end', () => {
          resolve('complete')
        })
      })
    })

    expect(broken).toBe('broken')
  })
})

describe('an event package', () => {
  it('still refuses any', async () => {
    const alone = new ServerlessLocalRun({ controllersPath: dir, prefixUrl: '/api/v1' })

    await expect(alone.start()).rejects.toThrow('Invalid HTTP method: "any"')
  })
})

describe('the emulator port', () => {
  it('is free after a close that lands while it binds', async () => {
    const wanted = await getFreePort()
    const late = new ServerlessLocalRun({ controllersPath: dir, prefixUrl: '/api/v1', port: wanted, forwardPort: 1 })
    const { server } = late as unknown as { server: { listen: (options: object) => Promise<string> } }
    const bind = server.listen.bind(server)
    let closing: Promise<void> | undefined

    server.listen = (options) => {
      const bound = bind(options)

      closing = late.close()

      return bound
    }

    await expect(late.start()).rejects.toThrow('closed')
    await closing
    expect(await canBind(wanted)).toBe(true)
  })

  it('falls back to a free port when the configured one is taken', async () => {
    const taken = await getFreePort()
    const blocker = net.createServer()

    await new Promise<void>((resolve) => {
      blocker.listen(taken, '127.0.0.1', resolve)
    })

    const second = new ServerlessLocalRun({ controllersPath: dir, prefixUrl: '/api/v1', port: taken, forwardPort: 1 })

    try {
      expect(await second.start()).not.toBe(taken)
    } finally {
      await second.close()
      blocker.close()
    }
  })
})
