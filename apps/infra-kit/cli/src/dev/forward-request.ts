import * as http from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'

/** Headers of one connection, not of the message: each side of a proxy sets its own. */
const HOP_BY_HOP = ['connection', 'keep-alive', 'proxy-connection', 'te', 'trailer', 'upgrade']

/** Methods Node gives no body by default, so a request without a length stays without one. */
const BODILESS = new Set(['GET', 'HEAD', 'DELETE', 'OPTIONS', 'TRACE'])

/** `rawHeaders` minus the hop-by-hop ones, still a flat list, so duplicates such as `Set-Cookie` survive. */
const endToEndHeaders = (message: IncomingMessage, extra: string[] = []): string[] => {
  const listed = (message.headers.connection ?? '').split(',').map((name) => {
    return name.trim().toLowerCase()
  })

  const dropped = new Set([...HOP_BY_HOP, ...listed, ...extra])
  const raw = message.rawHeaders

  return raw.filter((_value, index) => {
    // Names sit at even indexes, each followed by its value.
    return !dropped.has((raw[index - (index % 2)] ?? '').toLowerCase())
  })
}

/**
 * Send `req` unchanged to the HTTP server on loopback `port` and stream its answer into `res`. Never throws and
 * always ends `res`: 502 when the server gives no answer, a cut connection when it dies in the middle of one.
 */
export const forwardRequest = (req: IncomingMessage, res: ServerResponse, port: number): void => {
  let answer: IncomingMessage | undefined

  const fail = (error: unknown): void => {
    // The server may answer early and close while the body still uploads: that answer stands.
    if (answer?.complete) return

    if (res.headersSent) {
      res.destroy()

      return
    }

    // The rest of the body has no reader now, and an unread body would hold the connection.
    req.resume()
    // The reason phrase is explicit: a failed `writeHead` leaves the upstream's invalid one behind.
    res.writeHead(502, 'Bad Gateway', { 'content-type': 'application/json' })
    res.end(JSON.stringify({ message: `The Web Function did not answer: ${(error as Error).message}` }))
  }

  try {
    // Kept on the request: Node needs `transfer-encoding` to frame the body of a DELETE.
    const headers = endToEndHeaders(req)

    if (
      !BODILESS.has(req.method ?? '') &&
      req.headers['content-length'] === undefined &&
      req.headers['transfer-encoding'] === undefined
    ) {
      headers.push('Content-Length', '0')
    }

    // No agent: a restart replaces the server, and a pooled socket to the old one would be dead.
    const upstream = http.request({ host: '127.0.0.1', port, method: req.method, path: req.url, headers, agent: false })

    upstream.on('error', fail)

    upstream.on('response', (message) => {
      answer = message

      try {
        // Node frames the response itself from here on.
        const dropped = message.headers['transfer-encoding'] === undefined ? [] : ['transfer-encoding']

        res.writeHead(message.statusCode ?? 502, message.statusMessage, endToEndHeaders(message, dropped))
      } catch (error) {
        // A status line Node cannot write. Thrown here it would be an uncaught exception.
        answer = undefined
        upstream.destroy()
        fail(error)

        return
      }

      // Without it an SSE client waits for the first event to see the headers.
      res.flushHeaders()
      message.on('error', fail)
      message.pipe(res)
    })

    upstream.on('upgrade', (_message, socket) => {
      socket.destroy()
      fail(new Error('it switched protocols without being asked'))
    })

    // An answer before the end of the upload closes this socket. `pipe` then waits for a drain that never comes,
    // and the unread rest of the body would block the client and its next request.
    upstream.on('close', () => {
      req.unpipe(upstream)
      req.resume()
    })

    res.on('close', () => {
      if (!res.writableFinished) upstream.destroy()
    })

    req.pipe(upstream)
  } catch (error) {
    fail(error)
  }
}
