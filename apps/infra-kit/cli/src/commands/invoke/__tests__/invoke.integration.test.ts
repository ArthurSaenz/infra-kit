import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { KILL_SWITCHES, buildCliBundle } from 'src/__tests__/helpers/build-cli-bundle'

/**
 * @fileoverview
 * `ik invoke` through the built `cli.js` and its real `invoke-child.js`: exit codes, the one JSON document on
 * stdout, and the life of the child process exist only between real processes.
 */

const MANIFEST = `
provider:
  environment:
    QUEUE_URL: \${ssm:/queue}
functions:
  sweep:
    handler: dist/jobs.sweep
    timeout: 300
    events: [{ schedule: rate(1 hour) }]
  deliver:
    handler: dist/jobs.deliver
    events: [{ sqs: { arn: x } }]
  failing: { handler: dist/jobs.failing, events: [{ schedule: rate(1 hour) }] }
  quits: { handler: dist/jobs.quits, events: [{ schedule: rate(1 hour) }] }
  slow: { handler: dist/jobs.slow, events: [{ schedule: rate(1 hour) }] }
  hangs: { handler: dist/jobs.hangs, timeout: 300, events: [{ schedule: rate(1 hour) }] }
  circular: { handler: dist/jobs.circular, events: [{ schedule: rate(1 hour) }] }
  noExport: { handler: dist/jobs.nope, events: [{ schedule: rate(1 hour) }] }
  badImport: { handler: dist/throws.run, events: [{ schedule: rate(1 hour) }] }
  unbuilt: { handler: dist/unbuilt.run, events: [{ schedule: rate(1 hour) }] }
`

// The module-scope timer stands for the travelist handlers' Postgres pool: it keeps a process alive.
const JOBS = `
import { writeFileSync } from 'node:fs'
writeFileSync(process.env.MARKER, String(process.pid))
setInterval(() => {}, 1000)
export const sweep = async (event, context) => {
  console.log('to stdout'); console.error('to stderr')
  process.send({ type: 'returned', json: '"forged"' })
  return { event, name: context.functionName, left: context.getRemainingTimeInMillis(), cwd: process.cwd() }
}
export const deliver = async (event) => {
  if (event.Records?.[0].body === '"bad"') return { batchItemFailures: [{ itemIdentifier: 'm1' }] }
  return event
}
export const failing = async () => { throw new RangeError('boom') }
export const quits = async () => { process.exit(0) }
export const slow = async () => { await new Promise((r) => setTimeout(r, 400)); return 'done' }
export const hangs = async () => { console.log('hanging'); await new Promise(() => {}) }
export const circular = async () => { const a = {}; a.a = a; return a }
`

interface Run {
  code: number | null
  signal: NodeJS.Signals | null
  stdout: string
  stderr: string
}

let root = ''
let repo = ''
let marker = ''
let cliPath = ''
let outDir = ''

const write = (file: string, text: string): void => {
  mkdirSync(dirname(join(repo, file)), { recursive: true })
  writeFileSync(join(repo, file), text)
}

const start = (args: string[], env: Record<string, string> = {}) => {
  return spawn(process.execPath, [cliPath, 'invoke', ...args], {
    cwd: repo,
    env: {
      PATH: '/usr/bin:/bin',
      HOME: root,
      NO_COLOR: '1',
      MARKER: marker,
      INFRA_KIT_ENV: 'dev',
      ...KILL_SWITCHES,
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

const collect = (child: ReturnType<typeof start>): Promise<Run> => {
  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''

    child.stdout.on('data', (chunk) => {
      stdout += String(chunk)
    })

    child.stderr.on('data', (chunk) => {
      stderr += String(chunk)
    })

    child.on('close', (code, signal) => {
      resolve({ code, signal, stdout, stderr })
    })
  })
}

const run = (args: string[], env?: Record<string, string>): Promise<Run> => {
  return collect(start([...args, '--json'], env))
}

const json = (result: Run): Record<string, unknown> => {
  return JSON.parse(result.stdout) as Record<string, unknown>
}

const waitFor = async (check: () => boolean): Promise<void> => {
  const deadline = Date.now() + 10_000

  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out waiting')

    await new Promise((resolve) => {
      setTimeout(resolve, 25)
    })
  }
}

const hasProcess = (pid: number): boolean => {
  try {
    process.kill(pid, 0)

    return true
  } catch {
    return false
  }
}

const handlerPid = (): number => {
  return Number(readFileSync(marker, 'utf8'))
}

beforeAll(async () => {
  ;({ outDir, cliPath } = await buildCliBundle('invoke-'))
  root = realpathSync(mkdtempSync(join(tmpdir(), 'invoke-')))
  repo = join(root, 'repo')
  marker = join(root, 'imported')

  write('pnpm-workspace.yaml', 'packages: []\n')
  write('apps/tours/api/package.json', JSON.stringify({ name: 'tours-api', type: 'module' }))
  write('apps/tours/api/serverless.yml', MANIFEST)
  write('apps/tours/api/src/controllers_server/server.ts', '')
  write('apps/tours/api/dist/jobs.js', JOBS)
  write('apps/tours/api/dist/throws.js', "throw new Error('Missing ORGANIZED_TOURS_DB_URL')\n")
  write('apps/broken/api/serverless.yml', 'functions: [\n')
  write('apps/site/api/src/controllers_server/server.ts', '')
  write('event.json', '{"any":[1]}')
  spawnSync('/usr/bin/git', ['init', '-q', repo])
}, 120_000)

beforeEach(() => {
  rmSync(marker, { force: true })
})

afterAll(() => {
  if (outDir) rmSync(outDir, { recursive: true, force: true })
  if (root) rmSync(root, { recursive: true, force: true })
})

describe('ik invoke (spawned cli.js)', () => {
  it('runs a scheduled handler and keeps stdout one JSON document', async () => {
    const result = await run(['tours', 'sweep', '--yes'])
    const document = json(result)

    expect(result.code, result.stderr).toBe(0)

    expect(document).toMatchObject({
      command: 'invoke',
      app: 'tours',
      packageName: 'tours-api',
      ok: true,
      env: 'dev',
      missingEnv: ['QUEUE_URL'],
      exceededTimeout: false,
      result: {
        name: 'sweep',
        cwd: join(repo, 'apps/tours/api'),
        event: { source: 'aws.events', 'detail-type': 'Scheduled Event' },
      },
    })

    expect(result.stderr).toContain('to stdout')
    expect(result.stderr).toContain('to stderr')
    // A 300 s timeout: the CLI must not wait for its timer, nor warn.
    expect(result.stderr).not.toContain('passed its')
    expect(hasProcess(handlerPid())).toBe(false)
  })

  it('passes --body as one record and --event unchanged', async () => {
    const body = '{ "id":  7 }'

    expect(json(await run(['tours', 'deliver', '--body', body, '--yes']))).toMatchObject({
      result: { Records: [{ body }] },
    })

    expect(json(await run(['tours', 'deliver', '--event', 'event.json', '--yes'])).result).toEqual({ any: [1] })
  })

  it('previews without --yes and does not import the handler', async () => {
    const result = await run(['tours', 'sweep'])

    expect(result.code).toBe(2)

    expect(json(result)).toMatchObject({
      status: 'confirmation_required',
      rerun: ['invoke', 'tours', 'sweep', '--json', '--yes'],
      plan: {
        packageName: 'tours-api',
        function: 'sweep',
        handler: 'dist/jobs.sweep',
        event: { kind: 'schedule' },
        env: 'dev',
      },
    })

    expect(existsSync(marker)).toBe(false)
  })

  it.each([
    [[], 'app', ['broken', 'tours']],
    [['site', 'sweep'], 'app', ['broken', 'tours']],
    [['tours'], 'function', undefined],
    [['tours', 'nope'], 'function', undefined],
  ])('refuses the names %j with the choices', async (args, argument, choices) => {
    const result = await run([...args, '--yes'])
    const document = json(result)

    expect(result.code).toBe(2)
    expect(document).toMatchObject({ status: 'argument_required', argument })

    const offered = (document.choices as { properties: Record<string, { enum: string[] }> }).properties[argument]!.enum

    if (choices) expect(offered).toEqual(choices)
    else expect(offered).toContain('sweep')
  })

  it.each([
    [['tours', 'deliver'], 'event_required', '--body'],
    [['tours', 'unbuilt'], 'handler_not_built', 'pnpm --filter tours-api run build'],
    [['broken', 'x'], 'invalid_manifest', 'serverless.yml'],
  ])('refuses %j before the confirmation', async (args, reason, text) => {
    const result = await run(args)

    expect(result.code).toBe(2)
    expect(json(result)).toMatchObject({ status: 'refused', reason })
    expect(result.stderr).toContain(text)
  })

  it.each([
    [['failing'], 'RangeError', 'boom'],
    [['quits'], 'NoResult', 'code 0'],
    [['circular'], 'TypeError', 'circular'],
    [['noExport'], 'TypeError', 'sweep'],
    [['badImport'], 'Error', 'ORGANIZED_TOURS_DB_URL'],
  ])('exits 1 when %j does not return a value', async (args, name, message) => {
    const result = await run(['tours', ...args, '--yes'])

    expect(result.code, result.stderr).toBe(1)

    expect(json(result)).toMatchObject({
      ok: false,
      result: null,
      error: { name, message: expect.stringContaining(message) as string },
    })
  })

  it('exits 1 for failed batch items', async () => {
    const result = await run(['tours', 'deliver', '--body', '"bad"', '--yes'])

    expect(result.code).toBe(1)
    expect(json(result)).toMatchObject({ ok: false, error: null, batchItemFailures: [{ itemIdentifier: 'm1' }] })
  })

  it('warns past the timeout, lets the handler finish and exits 0', async () => {
    const result = await run(['tours', 'slow', '--yes'], { DEV_SERVER_TIMEOUT_MS: '50' })

    expect(result.code, result.stderr).toBe(0)
    expect(json(result)).toMatchObject({ ok: true, result: 'done', exceededTimeout: true })
    expect(result.stderr).toContain('passed its 0.05s timeout')
  })

  it.each([
    ['SIGTERM', 143],
    ['SIGKILL', null],
  ] as const)('leaves no handler process after %s to the CLI', async (signal, code) => {
    const child = start(['tours', 'hangs', '--yes', '--json'])
    const finished = collect(child)

    await waitFor(() => {
      return existsSync(marker) && readFileSync(marker, 'utf8') !== ''
    })

    const pid = handlerPid()

    child.kill(signal)

    expect((await finished).code).toBe(code)

    await waitFor(() => {
      return !hasProcess(pid)
    })
  })
})
