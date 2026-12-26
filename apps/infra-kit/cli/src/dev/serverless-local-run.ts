import type { APIGatewayProxyEvent, APIGatewayProxyEventQueryStringParameters, Context } from 'aws-lambda'
import fastify from 'fastify'
import type { FastifyReply, FastifyRequest } from 'fastify'
import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import type { Server } from 'node:http'
import * as path from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { parse as parseYaml } from 'yaml'

import { createDevLogger } from './dev-logger.js'
import { forwardRequest } from './forward-request.js'
import type { ILogger } from './interfaces.js'
import { createLambdaContext, readTimeoutOverrideMs } from './lambda-context.js'
import { enterAttribution, runAttributed } from './log-attribution.js'
import type { BackendRunner } from './runner-types.js'
import { splitHandler } from './serverless-manifest.js'

export interface IServerConfig {
  controllersPath: string
  prefixUrl?: string
  /**
   * PREFERRED bind port. A number is tried first and, on `EADDRINUSE`, the runner falls
   * back to an ephemeral `listen(0)` port. `undefined` (no explicit config) binds an
   * ephemeral port straight away. After {@link ServerlessLocalRun.start} the field is
   * mutated in place to the ACTUAL bound port so `/__health` reports the real port.
   */
  port?: number
  /** App folder name, surfaced by the `/__health` endpoint. Optional. */
  appName?: string
  /**
   * Structured per-request sink. When provided, every response emits `{ method, path, status, ms }`
   * (path already trimmed of any query string) so the caller can tag + timestamp it — the dev-server
   * routes this into its renderer's live tail. Independent of the env-gated raw stdout line below.
   */
  onRequestLog?: (event: { method: string; path: string; status: number; ms: number }) => void
  /**
   * The service tag (`<app>/api`) every line this app emits is filed under — a handler's `console.log`,
   * a Powertools line, a dependency's banner. The backend is IN-PROCESS and multi-app, so nothing in a
   * raw stdout write says which app wrote it; entering an `AsyncLocalStorage` context per request is
   * what makes the attribution possible at all. Omit → those lines land in the runner's fallback bucket.
   */
  serviceTag?: string
  /**
   * Loopback port of the package's Web Function. When set, every request the `serverless.yml` routes do not own
   * goes there unchanged, `/__health` included. Omit → the emulator is the whole backend.
   */
  forwardPort?: number
}

type HttpMethod = 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH' | 'HEAD' | 'OPTIONS'

const HTTP_METHODS: readonly HttpMethod[] = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS']

/** `{proxy+}` at the end of a path: takes the rest of it, which fastify spells `*` and names `*`. */
const GREEDY_PARAMETER = /\{([^{}]+)\+\}$/

/** Marks a preflight's question to our own router; see {@link ServerlessLocalRun.ownsRequest}. */
const PROBE_HEADER = 'x-infra-kit-route-probe'

/** One `http` event with the function that handles it. */
interface HttpRoute {
  http: { method: string; path: string }
  funcDef: { handler?: string }
}

/** True for a request the `serverless.yml` routes answer. API Gateway matches no empty path parameter. */
const matchesLambdaRoute = (request: FastifyRequest): boolean => {
  return !request.is404 && !Object.values((request.params ?? {}) as Record<string, string>).includes('')
}

/** True when a listen error is a port-already-in-use (`EADDRINUSE`) failure. */
const hasAddressInUse = (error: unknown): boolean => {
  return (error as { code?: string } | null)?.code === 'EADDRINUSE'
}

type HandlerResult = Promise<{
  body: string
  headers?: Record<string, string>
  multiValueHeaders?: Record<string, string[]>
  statusCode: number
}>

/** A redirect's empty body and a non-JSON body pass through as they are, the way API Gateway sends them. */
const parseBody = (body: string | undefined): unknown => {
  if (!body) return undefined

  try {
    return JSON.parse(body)
  } catch {
    return body
  }
}

/** Default simulated Lambda timeout; overridable via `DEV_SERVER_TIMEOUT_MS`. */
const DEFAULT_LAMBDA_TIMEOUT_MS = 30_000

/**
 * Whether to emit a one-line `<method> <url> → <status> <ms>ms` log per request.
 * Off by default; opt in with `DEV_SERVER_REQUEST_LOG=1` (kept out of the JSON
 * dev logger so the line stays terminal-readable).
 */
const hasRequestLogEnabled = (): boolean => {
  return process.env.DEV_SERVER_REQUEST_LOG === '1'
}

export class ServerlessLocalRun implements BackendRunner {
  /** A restart re-imports the handler modules into this same process. */
  public readonly reloadsInPlace = true
  public readonly ownsChild = false
  /** Busts Node ESM `import()` cache on each new server instance (watch restart). */
  private readonly importCacheBust: string
  private readonly logger: ILogger
  private readonly server: ReturnType<typeof fastify>
  private readonly controllers: Record<
    string,
    {
      action: Record<string, (event: APIGatewayProxyEvent, ctx: Context, log: ILogger) => HandlerResult>
      handler: string
    }
  > = {}

  /** `method urlAction` keys reserved synchronously, so duplicates are caught before any async import. */
  private readonly registeredRouteKeys = new Set<string>()
  /** Random per instance, so no client can pass its own request off as a probe. */
  private readonly probeToken = randomUUID()
  private closed = false

  constructor(private readonly serverConfig: IServerConfig) {
    this.importCacheBust = `${Date.now()}`
    this.logger = createDevLogger('LocalServer')
    this.serverConfig.prefixUrl = this.serverConfig.prefixUrl ?? ''

    // Forwarding makes the router decide who owns a request, so it must match what `serverless.yml` declares and
    // nothing else: no implicit HEAD, and no 414 for a long segment the Web Function may accept.
    this.server = fastify(
      serverConfig.forwardPort === undefined
        ? { logger: false }
        : { logger: false, exposeHeadRoutes: false, routerOptions: { maxParamLength: Number.MAX_SAFE_INTEGER } },
    )

    // Add CORS support for local development
    this.server.addHook('onRequest', async (request: FastifyRequest, reply: FastifyReply) => {
      if (this.matchesProbe(request)) return reply.code(matchesLambdaRoute(request) ? 200 : 404).send()

      // Claim every line the rest of this request emits for this app. `enterWith` (not `run`) because
      // fastify owns the call into the handler — we cannot wrap it. Entering here makes the WHOLE
      // remaining hook chain a continuation of this context: the handler, `onResponse` (where the raw
      // request line is written), and the error handler all attribute to the same app.
      const serviceTag = this.serverConfig.serviceTag

      if (serviceTag != null) enterAttribution(serviceTag)

      // Before any CORS header: the Web Function answers for its own routes, preflight included. And before
      // fastify parses the body, so the bytes pass unread.
      const { forwardPort } = this.serverConfig

      if (forwardPort !== undefined && !(await this.ownsRequest(request))) {
        this.forward(request, reply, forwardPort)

        return reply
      }

      reply.header('Access-Control-Allow-Origin', '*')
      reply.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, PATCH, OPTIONS')
      reply.header('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With')

      // Handle preflight OPTIONS requests
      if (request.method === 'OPTIONS') {
        return reply.status(204).send()
      }
    })

    // Per-request visibility for live dev traffic. Two independent sinks: a structured
    // `onRequestLog` callback (the dev-server tags + timestamps it in its tail) and/or the
    // legacy env-gated raw stdout line (standalone use). Registered only when at least one is on.
    const onRequestLog = this.serverConfig.onRequestLog

    if (hasRequestLogEnabled() || onRequestLog) {
      this.server.addHook('onResponse', async (request: FastifyRequest, reply: FastifyReply) => {
        if (this.matchesProbe(request)) return

        const ms = Math.round(reply.elapsedTime)
        // Trim the query string so the tail shows a clean route, not `?a=b` noise.
        const requestPath = request.url.split('?')[0] ?? request.url

        onRequestLog?.({ method: request.method, path: requestPath, status: reply.statusCode, ms })
        if (hasRequestLogEnabled()) {
          process.stdout.write(`${request.method} ${request.url} → ${reply.statusCode} ${ms}ms\n`)
        }
      })
    }
  }

  /**
   * The registered `METHOD /path` route keys (sorted). Excludes the internal
   * `/__health` liveness route, which is registered outside {@link defineRoute} and
   * never added to {@link registeredRouteKeys}. Used by the runner's startup route dump.
   */
  public getRegisteredRoutes(): string[] {
    return [...this.registeredRouteKeys].sort()
  }

  /**
   * Boot the server and RETURN the actual bound port. Under dynamic allocation the port is
   * a runtime fact known only after `listen`, so the caller must consume this return value
   * (never the static config port). {@link serverConfig.port} is mutated in place to the
   * bound port so `/__health` reports the real value.
   */
  public async start(): Promise<number> {
    // A forwarding emulator leaves `/__health` to the Web Function: its answer covers the child too.
    if (this.serverConfig.forwardPort === undefined) this.registerHealthRoute()

    await this.loadRoutes()

    // Closed while the handlers loaded: `listen` on a closed fastify would never settle.
    if (this.closed) throw new Error('closed before it listened')

    const boundPort = await this.listenWithFallback()

    // Closed during the bind: fastify binds anyway, and its own close has already run.
    if (this.closed) {
      ;(this.server.server as Server).close()

      throw new Error('closed while it bound its port')
    }

    this.serverConfig.port = boundPort

    this.logger.info(`Server listening on http://127.0.0.1:${boundPort}`, {
      address: `http://127.0.0.1:${boundPort}`,
    })

    return boundPort
  }

  /**
   * Bind the server and return the ACTUAL bound port. With an explicitly-configured
   * preferred port, try it first and fall back to an ephemeral `listen(0)` on `EADDRINUSE`
   * so extra worktrees never collide; with no preferred port (`undefined`), bind ephemeral
   * straight away. Non-`EADDRINUSE` errors propagate.
   */
  private async listenWithFallback(): Promise<number> {
    const preferred = this.serverConfig.port

    if (preferred != null) {
      try {
        await this.server.listen({ port: preferred, host: '127.0.0.1' })

        return this.readBoundPort()
      } catch (error) {
        if (!hasAddressInUse(error)) {
          throw error
        }
      }
    }

    await this.server.listen({ port: 0, host: '127.0.0.1' })

    return this.readBoundPort()
  }

  /** Read the concrete bound port from the underlying HTTP server after `listen`. */
  private readBoundPort(): number {
    const address = (this.server.server as Server).address()

    if (address == null || typeof address === 'string') {
      throw new Error('Server address unavailable after listen()')
    }

    return address.port
  }

  /** Close the server (for watch/restart). */
  public async close(): Promise<void> {
    this.closed = true

    const raw = this.server.server as Server

    if (typeof raw.closeAllConnections === 'function') {
      raw.closeAllConnections()
    }
    await this.server.close()
  }

  /**
   * Register a fixed `GET /__health` liveness route returning 200. The path is
   * unprefixed (serverless.yml routes carry the `prefixUrl`, e.g. `/api/v1/...`),
   * so it never collides with a handler route.
   */
  private registerHealthRoute(): void {
    this.server.route({
      method: 'GET',
      url: '/__health',
      handler: (_request: unknown, reply: { code: (n: number) => { send: (body: unknown) => void } }) => {
        return reply.code(200).send({
          status: 'ok',
          app: this.serverConfig.appName ?? null,
          port: this.serverConfig.port,
        })
      },
    })
  }

  /**
   * Whether a Lambda route answers `request`. A preflight belongs to the owner of the method it asks about, and
   * only the router can say who that is for a concrete URL, so the server asks itself with a marked request.
   */
  // Not `hasRoute`: it compares patterns. Beside `POST /x/special` it denies `GET /x/special`, which
  // `GET /x/{id}` serves.
  private async ownsRequest(request: FastifyRequest): Promise<boolean> {
    if (matchesLambdaRoute(request)) return true
    if (request.method !== 'OPTIONS') return false

    const wanted = HTTP_METHODS.find((method) => {
      return method === request.headers['access-control-request-method']
    })

    // `inject` throws for a method it does not know.
    if (wanted === undefined) return false

    const answer = await this.server.inject({
      method: wanted,
      url: request.url,
      headers: { [PROBE_HEADER]: this.probeToken },
    })

    return answer.statusCode === 200
  }

  private matchesProbe(request: FastifyRequest): boolean {
    return request.headers[PROBE_HEADER] === this.probeToken
  }

  private forward(request: FastifyRequest, reply: FastifyReply, port: number): void {
    reply.hijack()

    if (request.headers.upgrade?.toLowerCase() === 'websocket') {
      reply.raw.writeHead(501, { 'content-type': 'application/json' })
      reply.raw.end(JSON.stringify({ message: 'infra-kit dev does not forward WebSocket upgrades' }))

      return
    }

    forwardRequest(request.raw, reply.raw, port)
  }

  private async loadRoutes(): Promise<void> {
    const serverlessYmlPath = path.join(this.serverConfig.controllersPath, 'serverless.yml')
    const fileContents = fs.readFileSync(serverlessYmlPath, 'utf8')

    const data = parseYaml(fileContents) as {
      functions: Record<string, { events?: Array<{ http?: { method: string; path: string } }>; handler?: string }>
    }

    const routes: HttpRoute[] = []

    if (!data?.functions) return

    for (const funcDef of Object.values(data.functions)) {
      if (!funcDef?.events?.length) continue
      for (const element of funcDef.events) {
        const http = element?.http

        if (!http) continue
        routes.push({ http, funcDef })
      }
    }

    const load = (selected: HttpRoute[]): Promise<void[]> => {
      return Promise.all(
        selected.map((route) => {
          return this.defineRoute(route)
        }),
      )
    }

    const matchesAny = ({ http }: HttpRoute): boolean => {
      return this.serverConfig.forwardPort !== undefined && String(http.method).toUpperCase() === 'ANY'
    }

    await load(
      routes.filter((route) => {
        return !matchesAny(route)
      }),
    )

    // Last, so an explicit method on the same path wins over `any`, as in API Gateway.
    await load(routes.filter(matchesAny))
  }

  private async defineRoute({ http, funcDef }: HttpRoute): Promise<void> {
    const forwards = this.serverConfig.forwardPort !== undefined
    const greedyName = forwards ? GREEDY_PARAMETER.exec(http.path.toString())?.[1] : undefined

    let url = http.path.toString()

    if (greedyName !== undefined) url = url.replace(GREEDY_PARAMETER, '*')

    url = url.replaceAll('{', ':').replaceAll('}', '')

    let urlAction = path.posix.join(this.serverConfig.prefixUrl ?? '', url)

    urlAction = urlAction[0] === '/' ? urlAction : `/${urlAction}`

    const method = String(http.method).toUpperCase()

    const methods = HTTP_METHODS.filter((candidate) => {
      return candidate === method || (forwards && method === 'ANY')
    })

    if (methods.length === 0) {
      throw new Error(`Invalid HTTP method: "${http.method}" for URL: ${urlAction}`)
    }

    // Key on method + path: two events can share a path but differ by method (e.g. GET/POST /users),
    // so keying on the path alone would let one handler overwrite the other. Reserve the key
    // synchronously (before the first `await`) so concurrent route loads detect a true duplicate.
    const routeKey = `${method} ${urlAction}`

    if (this.registeredRouteKeys.has(routeKey)) {
      throw new Error(`Duplicate route: ${routeKey}`)
    }
    this.registeredRouteKeys.add(routeKey)

    const { filepath, exportName: handler } = splitHandler(funcDef.handler ?? '')

    const controllerPath = path.join(this.serverConfig.controllersPath, `${filepath}.js`)
    const fileUrl = pathToFileURL(controllerPath)

    // Search params bust Node's ESM import cache so watch rebuilds load new `dist` output.
    //
    // NOT redundant with the runner's `?ikgen=<N>` generation hook, though it looks it — both change
    // once per restart and land on this same URL. Removing it was tried and reverted: with `?v=` gone
    // the specifier string is byte-identical across restarts, the re-import resolves to the module
    // already in the registry, and `resolveStaleFiles` correctly reports `still serving the OLD
    // handler.js`. The two mechanisms are complementary — `?v=` keeps the ENTRY re-resolvable, the
    // hook re-evaluates everything the entry imports. See `dev-server.test.ts`'s dist-change restart.
    fileUrl.searchParams.set('v', this.importCacheBust)

    // Attribute the handler module's IMPORT-TIME output — a banner from one of its deps, a top-level
    // log — to this app rather than the runner's fallback bucket. Honest limit: a library shared by two
    // apps is ONE module instance, so anything it registers at import keeps whichever app loaded it
    // first. That is inference, not declaration; the fallback bucket is named precisely so the wrong
    // guess is never made silently.
    const serviceTag = this.serverConfig.serviceTag

    const importHandler = async (): Promise<
      Record<string, (event: APIGatewayProxyEvent, ctx: Context, log: ILogger) => HandlerResult>
    > => {
      return (await import(fileUrl.href)) as Record<
        string,
        (event: APIGatewayProxyEvent, ctx: Context, log: ILogger) => HandlerResult
      >
    }

    const action = serviceTag == null ? await importHandler() : await runAttributed(serviceTag, importHandler)

    this.controllers[routeKey] = { action, handler }

    const traceLogger = this.logger.createChild({ serviceName: 'RequestLogger' })

    this.server.route({
      method: methods.filter((candidate) => {
        return method !== 'ANY' || !this.server.hasRoute({ method: candidate, url: urlAction })
      }),
      url: urlAction,
      handler: async (request: FastifyRequest, reply: FastifyReply) => {
        const controller = this.controllers[routeKey]

        if (!controller) throw new Error(`No controller for ${routeKey}`)
        const handlerFn = controller.action[controller.handler]

        if (!handlerFn) throw new Error(`No handler ${controller.handler} for ${urlAction}`)

        const { '*': rest, ...named } = (request.params ?? {}) as Record<string, string>
        const params = greedyName === undefined ? request.params : { ...named, [greedyName]: rest }

        const retVal = await handlerFn(
          this.getEventObj({
            body: request.body,
            query: request.query,
            params,
            headers: request.headers,
            httpMethod: method === 'ANY' ? request.method : method,
            resource: urlAction,
            // An event package has always received the route pattern here. A greedy route is useless without the
            // real path, and it exists only in this mode.
            path: forwards ? (request.url.split('?')[0] ?? urlAction) : urlAction,
          }),
          createLambdaContext({
            functionName: 'local-dev',
            timeoutMs: readTimeoutOverrideMs() ?? DEFAULT_LAMBDA_TIMEOUT_MS,
          }),
          traceLogger,
        )

        // API Gateway sends both maps; Set-Cookie can only ride in multiValueHeaders, one entry per cookie.
        reply.headers({ ...retVal.headers, ...retVal.multiValueHeaders })

        return reply.code(retVal?.statusCode ?? 500).send(parseBody(retVal.body))
      },
    })
  }

  private getEventObj(request: {
    body: unknown
    query: unknown
    params: unknown
    headers: unknown
    httpMethod: string
    resource: string
    path: string
  }): APIGatewayProxyEvent {
    const { httpMethod, path: requestPath, resource } = request

    const retVal = {
      body: request.body ? JSON.stringify(request.body) : null,
      headers: (request.headers ?? {}) as APIGatewayProxyEvent['headers'],
      multiValueHeaders: {},
      httpMethod,
      isBase64Encoded: false,
      path: requestPath,
      pathParameters: request.params ?? null,
      queryStringParameters: (request.query as APIGatewayProxyEventQueryStringParameters) ?? null,
      multiValueQueryStringParameters: null,
      stageVariables: null,
      requestContext: {
        accountId: '',
        apiId: '',
        authorizer: undefined,
        protocol: '',
        httpMethod,
        identity: {
          accessKey: null,
          accountId: null,
          apiKey: null,
          apiKeyId: null,
          caller: null,
          clientCert: null,
          cognitoAuthenticationProvider: null,
          cognitoAuthenticationType: null,
          cognitoIdentityId: null,
          cognitoIdentityPoolId: null,
          principalOrgId: null,
          sourceIp: 'devIp',
          user: null,
          userAgent: null,
          userArn: null,
        },
        path: requestPath,
        stage: '',
        requestId: '',
        requestTimeEpoch: 0,
        resourceId: '',
        resourcePath: resource,
      },
      resource,
    }

    ;(retVal as APIGatewayProxyEvent & { source: string }).source = 'aws.events'

    return retVal as APIGatewayProxyEvent
  }
}
