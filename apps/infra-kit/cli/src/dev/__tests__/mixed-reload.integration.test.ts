import * as esbuild from 'esbuild'
import { execFile } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import process from 'node:process'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'

import { buildOptions } from '../../../scripts/build.js'
import { createTempTracker, makeMonorepo } from './fixtures'

/**
 * @fileoverview
 * The three saves of a mixed package under `dev --watch`. They run in a real `node`, from a bundle: vitest
 * replaces `import()` with its own loader, so the module-generation hook this depends on would never run here.
 */

const CLI_ROOT = path.resolve(__dirname, '../../..')

/** Boots the runner over `argv[2]`, saves one file per step, and prints what both backends answered after it. */
const DRIVER = `
import fs from 'node:fs'
import path from 'node:path'
import { DevServerRunner } from './dev-server'

const root = process.argv[2]
const api = path.join(root, 'apps/mixy/api')
const files = {
  entry: path.join(api, 'dist/handler.js'),
  server: path.join(api, 'dist/controllers_server/server.js'),
  shared: path.join(root, 'packages/shared/dist/index.js'),
  cjs: path.join(root, 'packages/shared/dist/db/q.cjs'),
}
fs.mkdirSync(path.dirname(files.cjs), { recursive: true })
fs.writeFileSync(path.join(root, 'packages/shared/dist/cjs.cjs'), "module.exports = { q: require('./db/q.cjs') }\\n")
const imports = "import { shared } from " + JSON.stringify(files.shared) + "\\n"
const sources = {
  cjs: (v) => "module.exports = '" + v + "'\\n",
  entry: (v) => imports + "import " + JSON.stringify(path.join(root, 'packages/shared/dist/cjs.cjs')) + "\\nexport const ping = async () => ({ statusCode: 200, body: JSON.stringify({ own: '" + v + "', shared }) })\\n",
  server: (v) => imports + "import http from 'node:http'\\nconst [host, port] = process.env.AWS_LAMBDA_HTTP_ENDPOINT.split(':')\\nhttp.createServer((q, s) => s.end(JSON.stringify({ own: '" + v + "', shared }))).listen(Number(port), host)\\n",
  shared: (v) => "export const shared = '" + v + "'\\n",
}
const save = (name, version) => fs.writeFileSync(files[name], sources[name](version))
for (const name of Object.keys(files)) save(name, 'v1')

const logs = []
const noop = () => {}
const ui = { narrate: noop, log: (m) => logs.push(m), logFn: noop, bootStep: noop, ready: noop, refresh: noop, dispose: noop }
const proxy = {
  binPath: () => '/portless', hasAvailability: async () => true, hasServingProxy: async () => true,
  probeProxy: async () => 'serving', hasInstalledService: () => 'yes', registerAlias: async () => true, removeAlias: async () => {},
}
process.chdir(root)
const runner = new DevServerRunner({ watch: true }, async () => {}, () => ({ kill: async () => {} }), undefined, async () => ['mixy-api', 'shared'], ui, undefined, proxy)

const answers = async () => {
  const { port } = JSON.parse(fs.readFileSync(path.join(root, '.infra-kit/dev-context/mixy.json'), 'utf8'))
  return Promise.all(['/api/v1/ping', '/web'].map(async (url) => (await fetch('http://127.0.0.1:' + port + url)).json()))
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const restarted = async () => {
  for (let i = 0; i < 200; i++) {
    const summary = logs.filter((line) => line.includes('Restarted '))
    if (summary.length > 0) return summary
    await sleep(50)
  }
  return logs
}

await runner.start()
await sleep(1200)
const steps = { boot: { answers: await answers() } }
for (const name of ['entry', 'server', 'shared', 'cjs']) {
  logs.length = 0
  save(name, 'v2')
  const summary = await restarted()
  steps[name] = { answers: await answers(), summary }
}
fs.writeFileSync(path.join(root, 'steps.json'), JSON.stringify(steps))
await runner.shutdown()
process.exit(0)
`

const temp = createTempTracker()

afterEach(() => {
  temp.cleanup()
})

const bundleDriver = async (): Promise<string> => {
  const cache = path.join(CLI_ROOT, 'node_modules', '.cache')

  fs.mkdirSync(cache, { recursive: true })

  // Under this package's `node_modules`, so the external dependencies resolve (see `buildCliBundle`).
  const outDir = temp.register(fs.mkdtempSync(path.join(cache, 'mixed-reload-')))

  await esbuild.build({
    ...buildOptions,
    entryPoints: undefined,
    outdir: outDir,
    absWorkingDir: CLI_ROOT,
    stdin: { contents: DRIVER, resolveDir: path.join(CLI_ROOT, 'src', 'dev'), loader: 'js' },
  })

  return path.join(outDir, 'stdin.js')
}

describe('a mixed package under dev --watch', () => {
  it('serves new code from both backends after each save, and claims no stale file', async () => {
    const root = fs.realpathSync(
      temp.register(makeMonorepo([{ name: 'mixy', packageName: 'mixy-api', web: true, withHandler: true }])),
    )

    fs.mkdirSync(path.join(root, 'packages', 'shared', 'dist'), { recursive: true })
    fs.writeFileSync(path.join(root, 'packages', 'shared', 'package.json'), '{"name":"shared","type":"module"}')

    fs.writeFileSync(
      path.join(root, 'apps', 'mixy', 'api', 'serverless.yml'),
      'functions:\n  ping:\n    handler: dist/handler.ping\n    events:\n      - http: { method: get, path: ping }\n',
    )

    await promisify(execFile)(process.execPath, [await bundleDriver(), root], {
      timeout: 60_000,
      env: { ...process.env, DEV_SERVER_CHOKIDAR_POLL: '1' },
    })

    const steps = JSON.parse(fs.readFileSync(path.join(root, 'steps.json'), 'utf8')) as unknown
    const restarted = [expect.stringMatching(/^✅ Restarted mixy:\d+ ● up$/)]

    const both = (lambda: string, web: string, shared: string): unknown[] => {
      return [
        { own: lambda, shared },
        { own: web, shared },
      ]
    }

    expect(steps).toEqual({
      boot: { answers: both('v1', 'v1', 'v1') },
      entry: { answers: both('v2', 'v1', 'v1'), summary: restarted },
      server: { answers: both('v2', 'v2', 'v1'), summary: restarted },
      shared: { answers: both('v2', 'v2', 'v2'), summary: restarted },
      // `require` never loads a file twice, so a nested CommonJS module does stay old in the Lambda.
      cjs: {
        answers: both('v2', 'v2', 'v2'),
        summary: [expect.stringContaining('still serving the OLD q.cjs')],
      },
    })
  }, 90_000)
})
