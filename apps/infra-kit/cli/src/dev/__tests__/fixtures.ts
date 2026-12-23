/**
 * Shared test fixtures for the dev-server suites.
 *
 * Everything here is hermetic: temp dirs are created under the OS tmp dir and
 * returned to the caller (register them with a {@link createTempTracker} so an
 * `afterEach` can remove them). No module-level side effects — importing this
 * file never touches the filesystem, cwd, or env.
 */
import * as fs from 'node:fs'
import * as net from 'node:net'
import * as os from 'node:os'
import * as path from 'node:path'
import process from 'node:process'
import { vi } from 'vitest'

import type { PortlessDriver, ProxyProbeOutcome, ServiceInstalled } from 'src/dev/proxy/portless-driver'
import { ServerlessLocalRun } from 'src/dev/serverless-local-run'

/** Default URL prefix the fixtures serve routes under (matches the runner default). */
export const PREFIX = '/api/v1'

/** serverless.yml exposing ping (GET), echo (POST) and item (GET {id}) routes. */
const SERVERLESS_YML = [
  'service: testapp',
  'functions:',
  '  ping:',
  '    handler: dist/handler.ping',
  '    events:',
  '      - http:',
  '          method: get',
  '          path: ping',
  '  echo:',
  '    handler: dist/handler.echo',
  '    events:',
  '      - http:',
  '          method: post',
  '          path: echo',
  '  item:',
  '    handler: dist/handler.item',
  '    events:',
  '      - http:',
  '          method: get',
  '          path: item/{id}',
  '',
].join('\n')

/** serverless.yml with a single ping (GET) route — used for monorepo app fixtures. */
const MONOREPO_SERVERLESS_YML = [
  'service: svc',
  'functions:',
  '  ping:',
  '    handler: dist/handler.ping',
  '    events:',
  '      - http:',
  '          method: get',
  '          path: ping',
  '',
].join('\n')

/**
 * Compiled ESM handler written straight to `dist/*.js` (no build step). Each handler
 * echoes the Lambda event back as its JSON body so the HTTP->Lambda transform can be
 * asserted from the response. `version` lets a reload test tell v1 from v2 apart.
 */
export function handlerSource(version = 1): string {
  return [
    `const version = ${version}`,
    'const reply = (event, extra) => ({',
    '  statusCode: 200,',
    "  headers: { 'content-type': 'application/json', 'x-handler-version': String(version) },",
    '  body: JSON.stringify({ version, event, ...extra }),',
    '})',
    'export const ping = async (event) => reply(event, { route: "ping" })',
    'export const echo = async (event) => reply(event, { route: "echo" })',
    'export const item = async (event) => reply(event, { route: "item" })',
    '',
  ].join('\n')
}

/** Create an `apps/testapp/api`-shaped fixture with serverless.yml + a compiled dist handler. */
export function makeApiFixture(handlerVersion = 1): string {
  const apiDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ik-sls-run-'))

  fs.writeFileSync(path.join(apiDir, 'serverless.yml'), SERVERLESS_YML)
  // type:module so Node loads the plain dist/*.js as ESM (named exports available).
  fs.writeFileSync(path.join(apiDir, 'package.json'), JSON.stringify({ name: 'testapp-api', type: 'module' }))
  fs.mkdirSync(path.join(apiDir, 'dist'), { recursive: true })
  fs.writeFileSync(path.join(apiDir, 'dist', 'handler.js'), handlerSource(handlerVersion))

  return apiDir
}

/**
 * A compiled Web Function server (`dist/controllers_server/server.js`): a plain `node:http` server on
 * `AWS_LAMBDA_HTTP_ENDPOINT`. `/__health` answers `{ buildId, pid, grandchild }`, where `grandchild` is the pid
 * of one idle child it spawns, so a test can prove the whole process tree dies with the server.
 */
export function webServerSource(buildId = 'v1'): string {
  return [
    "import { spawn } from 'node:child_process'",
    "import http from 'node:http'",
    '',
    "const [host, port] = process.env.AWS_LAMBDA_HTTP_ENDPOINT.split(':')",
    "const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })",
    '',
    'const server = http.createServer((req, res) => {',
    "  if (req.url === '/__health') {",
    "    res.writeHead(200, { 'content-type': 'application/json' })",
    `    res.end(JSON.stringify({ buildId: ${JSON.stringify(buildId)}, pid: process.pid, grandchild: grandchild.pid }))`,
    '    return',
    '  }',
    '  res.writeHead(404)',
    '  res.end()',
    '})',
    '',
    'server.listen(Number(port), host, () => {',
    "  console.log(JSON.stringify({ level: 'INFO', message: 'listening' }))",
    '})',
    '',
  ].join('\n')
}

/** Write a Web Function package's source entry and its compiled `dist` entry into `apiDir`. */
export function writeWebFunction(apiDir: string, buildId = 'v1'): void {
  fs.mkdirSync(path.join(apiDir, 'src', 'controllers_server'), { recursive: true })
  fs.writeFileSync(path.join(apiDir, 'src', 'controllers_server', 'server.ts'), 'export {}\n')
  fs.mkdirSync(path.join(apiDir, 'dist', 'controllers_server'), { recursive: true })
  fs.writeFileSync(path.join(apiDir, 'dist', 'controllers_server', 'server.js'), webServerSource(buildId))
}

/** One app inside a monorepo fixture. */
export interface AppSpec {
  /** App folder name (e.g. client, backoffice). */
  name: string
  /** package.json `name`. Omit to leave package.json out (discovery falls back to the folder name). */
  packageName?: string
  /** Set false to create the app folder WITHOUT serverless.yml (should be ignored by discovery). */
  api?: boolean
  /** Also write package.json (type:module) + a real dist/handler.js so the app can actually boot. */
  withHandler?: boolean
  /** Also write the Web Function entry in `src/` and `dist/` (see {@link writeWebFunction}), plus package.json. */
  web?: boolean
  /** Set false to omit serverless.yml (default true), e.g. for a web-only package. */
  serverless?: boolean
  /**
   * Also scaffold `apps/<name>/ui/package.json`. `dev` (default true) controls whether it declares a
   * `scripts.dev` — a UI without one must be ignored by {@link discoverUiApps}. `viteConfig` (default
   * true) writes a `vite.config.ts` wiring the `infraKitDev` helper, which is what marks the UI's port
   * as runner-managed; set it false to model a framework that picks its own port.
   *
   * `viteSpecifier` picks WHICH module specifier that config imports the helper from, and defaults to
   * the current one. It is a parameter rather than a hard-coded literal on purpose: discovery decides
   * "is this UI managed?" by text-matching the specifier, so a fixture pinned to one literal would keep
   * every `managedPort` test green while the other specifier silently stopped being recognised in the
   * real world. Tests must exercise both.
   */
  ui?: {
    packageName?: string
    dev?: boolean
    viteConfig?: boolean
    viteSpecifier?: string
    /**
     * Write the config wiring the `infraKit()` vite PLUGIN instead of the raw `infraKitDev()` helper
     * (default false — every other fixture models today's real consumers, which all wire the bare
     * helper). Set true to model the plugin-wired shape `usesInfraKitVitePlugin` must recognise as
     * NOT missing the plugin.
     */
    vitePlugin?: boolean
    /**
     * Also write the UI's `infra-kit.config.ts` with a `dev.proxy` block declaring these routes. This is
     * the file the vite helper resolves the real proxy from, and the same file the broken-local-pairing
     * check reads — so a fixture without it declares no routes and can never degrade.
     *
     * `deployedUrlEnv` names the variable holding the deployed URL cloud routes proxy to; it defaults to
     * {@link deployedUrlEnvOf} the app. The value is read from `process.env`, so a test that needs a cloud
     * target sets that variable and one that models "not loaded" deletes it.
     */
    proxy?: {
      routes: Record<string, { packageName: string; from: ('local' | 'cloud')[]; default?: 'local' | 'cloud' }>
      deployedUrlEnv?: string
    }
  }
}

/** The `deployedUrlEnv` a fixture UI declares by default: `client` → `CLIENT_URL`. */
export function deployedUrlEnvOf(app: string): string {
  return `${app.toUpperCase().replaceAll('-', '_')}_URL`
}

/** Scaffold `apps/<app>/api`: serverless.yml, package.json, and (optionally) a compiled dist handler. */
function writeApi(root: string, app: AppSpec): void {
  const apiDir = path.join(root, 'apps', app.name, 'api')

  fs.mkdirSync(apiDir, { recursive: true })
  if (app.api !== false && app.serverless !== false) {
    fs.writeFileSync(path.join(apiDir, 'serverless.yml'), MONOREPO_SERVERLESS_YML)
  }
  if (app.packageName != null || app.withHandler || app.web) {
    fs.writeFileSync(
      path.join(apiDir, 'package.json'),
      JSON.stringify({ name: app.packageName ?? `${app.name}-api`, type: 'module' }),
    )
  }
  if (app.withHandler) {
    fs.mkdirSync(path.join(apiDir, 'dist'), { recursive: true })
    fs.writeFileSync(path.join(apiDir, 'dist', 'handler.js'), handlerSource(1))
  }
  if (app.web) writeWebFunction(apiDir)
}

/** Scaffold `apps/<app>/ui`: package.json, an optional vite config, and an optional `dev.proxy`. */
function writeUi(root: string, app: AppSpec & { ui: NonNullable<AppSpec['ui']> }): void {
  const { ui } = app
  const uiDir = path.join(root, 'apps', app.name, 'ui')

  fs.mkdirSync(uiDir, { recursive: true })

  const pkg: { name: string; type: string; scripts?: Record<string, string> } = {
    name: ui.packageName ?? `${app.name}-ui`,
    // `type: module` keeps Node from re-parsing the `.ts` config and printing MODULE_TYPELESS_PACKAGE_JSON
    // all over the test output — consumer UI packages declare it too, so this matches them.
    type: 'module',
  }

  if (ui.dev !== false) pkg.scripts = { dev: 'vite' }
  fs.writeFileSync(path.join(uiDir, 'package.json'), JSON.stringify(pkg))

  if (ui.viteConfig !== false) {
    fs.writeFileSync(
      path.join(uiDir, 'vite.config.ts'),
      ui.vitePlugin
        ? [
            "import { infraKit } from '@slip-stream-kit/vite'",
            "import { defineConfig } from 'vite'",
            '',
            'export default defineConfig({ plugins: [infraKit()] })',
            '',
          ].join('\n')
        : [
            `import { infraKitDev } from '${ui.viteSpecifier ?? '@slip-stream-kit/config/vite'}'`,
            "import { defineConfig } from 'vite'",
            '',
            'export default defineConfig(async ({ command }) => ({ server: await infraKitDev({ command }) }))',
            '',
          ].join('\n'),
    )
  }

  if (!ui.proxy) return

  const proxy = {
    templates: { local: 'https://<release>.<packageName>.localhost' },
    routes: ui.proxy.routes,
  }

  const deployedUrlEnv = ui.proxy.deployedUrlEnv ?? deployedUrlEnvOf(app.name)

  // A plain object export (not a function): `loadDev` accepts either, and this keeps the fixture free of
  // an import of `@slip-stream-kit/config`, which the temp dir cannot resolve.
  fs.writeFileSync(
    path.join(uiDir, 'infra-kit.config.ts'),
    `export default ${JSON.stringify({ requiredScripts: [], requiredFiles: [], deployedUrlEnv, dev: { proxy } }, null, 2)}\n`,
  )
}

/** Build a hermetic monorepo: pnpm-workspace.yaml + `apps/<app>/api/serverless.yml` per spec. */
export function makeMonorepo(apps: AppSpec[]): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ik-monorepo-'))

  fs.writeFileSync(path.join(root, 'pnpm-workspace.yaml'), 'packages:\n  - apps/*\n')
  fs.mkdirSync(path.join(root, 'apps'), { recursive: true })

  for (const app of apps) {
    writeApi(root, app)
    if (app.ui) writeUi(root, { ...app, ui: app.ui })
  }

  return root
}

/** Ask the OS for a currently-free TCP port on localhost, then release it. */
export async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()

    srv.unref()
    srv.on('error', reject)

    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      const port = typeof addr === 'object' && addr != null ? addr.port : 0

      srv.close(() => {
        return resolve(port)
      })
    })
  })
}

/** True if a fresh listener can bind `port` — i.e. the previous server released it. */
export async function canBind(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.createServer()

    srv.once('error', () => {
      return resolve(false)
    })

    srv.listen(port, '127.0.0.1', () => {
      return srv.close(() => {
        return resolve(true)
      })
    })
  })
}

/**
 * Boot a server against `apiDir` on `port`. No `chdir`: `ServerlessLocalRun` reads
 * `serverless.yml` and imports the handler from `controllersPath` (absolute), so booting
 * is cwd-independent. The caller owns the returned server's lifecycle (call `close()` in teardown).
 */
export async function boot(
  apiDir: string,
  port: number,
  appName = 'testapp',
  prefixUrl = PREFIX,
): Promise<ServerlessLocalRun> {
  const server = new ServerlessLocalRun({ controllersPath: apiDir, prefixUrl, port, appName })

  await server.start()

  return server
}

/** A registry of temp dirs so an `afterEach` can remove everything created in a test. */
export interface TempTracker {
  /** Register a dir for cleanup and return it (so calls can be inlined). */
  register: (dir: string) => string
  /** Remove every registered dir and clear the registry. */
  cleanup: () => void
}

export function createTempTracker(): TempTracker {
  const dirs: string[] = []

  return {
    register: (dir: string): string => {
      dirs.push(dir)

      return dir
    },
    cleanup: (): void => {
      for (const dir of dirs.splice(0)) {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    },
  }
}

/** Snapshot `process.env` so tests can restore it after mutating per-app port vars. */
export function snapshotEnv(): NodeJS.ProcessEnv {
  return { ...process.env }
}

/** Restore a `process.env` snapshot taken by {@link snapshotEnv}. */
export function restoreEnv(snapshot: NodeJS.ProcessEnv): void {
  process.env = { ...snapshot }
}

/** Snapshot the current working directory (fixtures chdir for serverless.yml resolution). */
export function snapshotCwd(): string {
  return process.cwd()
}

/** Restore a cwd snapshot taken by {@link snapshotCwd}. */
export function restoreCwd(dir: string): void {
  process.chdir(dir)
}

/**
 * Spy `process.stdout.write`, pushing every written chunk into `sink`. The caller owns
 * the returned spy's lifecycle (`spy.mockRestore()` in a `finally`). Used by the dev-server
 * table / route-dump / request-log tests to assert on captured startup + request output.
 */
export function spyStdoutWrite(sink: string[]): ReturnType<typeof vi.spyOn> {
  return vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown): boolean => {
    sink.push(String(chunk))

    return true
  }) as never)
}

/** Records what a {@link makeFakeProxy} driver was asked to do, for assertions. */
export interface FakeProxy {
  driver: PortlessDriver
  registered: Array<[string, number]>
  removed: string[]
  /** Ports `ensureDaemon` was asked to bring up — proves the resolved proxy port reaches the daemon. */
  ensuredPorts: number[]
}

/** A `daemonOk` that refuses every port — portless is installed, but no daemon ever comes up. */
export const daemonNeverStarts = (): boolean => {
  return false
}

/**
 * A fake portless driver that records register/remove/ensure calls; `available` gates the whole feature.
 * `daemonOk` decides per-port whether the daemon comes up — the real driver refuses a privileged port it
 * cannot bind, which is exactly what drives the unprivileged fallback. Defaults to `available` for every
 * port (the historical all-or-nothing fake).
 *
 * `events` is an optional ORDERED sink shared with other fakes (e.g. a fake `turboWatch.kill`). `removed`
 * alone proves only THAT an alias was deregistered, never WHEN — so an ordering regression in `shutdown()`
 * would pass unnoticed. Push into a shared `events` array from every fake to assert relative order.
 */
/**
 * The `dist/cli.js` the fake driver claims to run. The **space is deliberate**: a checkout under
 * `~/My Projects` is not exotic, and it is the only way a caller that renders a remediation gets its shell
 * quoting exercised end-to-end. A shell-safe path here would let an unquoted rendering pass.
 */
export const FAKE_PORTLESS_BIN = '/Users/dev/My Projects/repo/node_modules/portless/dist/cli.js'

/**
 * Extra classification knobs for {@link makeFakeProxy}, layered on at the end so every positional call site
 * (there are many, across dev-server.test.ts) keeps compiling unchanged.
 */
export interface FakeProxyOptions {
  /**
   * What {@link PortlessDriver.hasInstalledService} reports when `daemonOk` says the daemon is down. Defaults
   * to `'no'` — the historical fake behaved as "never installed", and ensureProxy's tests that pre-date the
   * W5 classification assert exactly that message shape.
   */
  serviceInstalled?: ServiceInstalled
  /**
   * When `daemonOk` says the daemon is down, should {@link PortlessDriver.probeProxy} report `'not-portless'`
   * (something else is squatting on the port) instead of `'daemon-down'` (nothing is listening at all)? Only
   * meaningful when `available` is `true` — an absent binary is caught earlier and never reaches this probe.
   */
  notPortless?: boolean
}

export const makeFakeProxy = (
  available: boolean,
  daemonOk: (port: number) => boolean = () => {
    return available
  },
  events?: string[],
  options?: FakeProxyOptions,
): FakeProxy => {
  const registered: Array<[string, number]> = []
  const removed: string[] = []
  const ensuredPorts: number[] = []
  const serviceInstalled = options?.serviceInstalled ?? 'no'
  const notPortless = options?.notPortless ?? false

  const driver: PortlessDriver = {
    binPath: () => {
      return available ? FAKE_PORTLESS_BIN : null
    },
    hasAvailability: () => {
      return Promise.resolve(available)
    },
    hasServingProxy: (port) => {
      ensuredPorts.push(port)

      return Promise.resolve(available && daemonOk(port))
    },
    probeProxy: (port) => {
      ensuredPorts.push(port)

      let outcome: ProxyProbeOutcome = 'daemon-down'

      if (available && daemonOk(port)) {
        outcome = 'serving'
      } else if (notPortless) {
        outcome = 'not-portless'
      }

      return Promise.resolve(outcome)
    },
    hasInstalledService: () => {
      return serviceInstalled
    },
    registerAlias: (name, port) => {
      registered.push([name, port])

      return Promise.resolve(true)
    },
    removeAlias: (name) => {
      removed.push(name)
      events?.push('removeAlias')

      return Promise.resolve()
    },
  }

  return { driver, registered, removed, ensuredPorts }
}

/**
 * A working portless driver (its daemon comes up on every port). EVERY test that reaches
 * `DevServerRunner.start()` must inject this (8th ctor arg): without it the runner builds the REAL
 * driver, and `start()` then depends on a portless daemon happening to run on the host — a green that
 * survives only on the author's machine, and which spawns an unreaped daemon plus mutates the
 * machine-global `~/.portless/routes.json` everywhere else.
 */
export const workingProxy = (): PortlessDriver => {
  return makeFakeProxy(true).driver
}
