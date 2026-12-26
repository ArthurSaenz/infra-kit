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
  callback: { handler: dist/jobs.callback, events: [{ schedule: rate(1 hour) }] }
  succeed: { handler: dist/jobs.succeed, events: [{ schedule: rate(1 hour) }] }
  oddError: { handler: dist/jobs.oddError, events: [{ schedule: rate(1 hour) }] }
  chatty: { handler: dist/jobs.chatty, events: [{ schedule: rate(1 hour) }] }
  silenced: { handler: dist/jobs.silenced, events: [{ schedule: rate(1 hour) }] }
  cleans: { handler: dist/interrupts.cleans, timeout: 300, events: [{ schedule: rate(1 hour) }] }
  stubborn: { handler: dist/interrupts.stubborn, timeout: 300, events: [{ schedule: rate(1 hour) }] }
  trapped: { handler: dist/traps.run, timeout: 300, events: [{ schedule: rate(1 hour) }] }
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
export const callback = (event, context, done) => { setTimeout(() => done(null, 'late'), 50) }
export const succeed = async (event, context) => { context.succeed('x') }
export const oddError = async () => { throw Object.assign(new Error(), { name: 7, message: { code: 'E_X' } }) }
export const chatty = async () => {
  for (let i = 0; i < 20; i++) { console.log('line', i); await new Promise((r) => setTimeout(r, 20)) }
  writeFileSync(process.env.MARKER, 'finished')
}
export const silenced = async () => { process.stdout.write = () => true; process.stderr.write = () => true; return 'ok' }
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
  expect(result.stdout, `exit ${result.code}, signal ${result.signal}\n${result.stderr}`).not.toBe('')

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

  write(
    'apps/tours/api/dist/traps.js',
    "import { writeFileSync } from 'node:fs'\nprocess.on('SIGTERM', () => process.exit(0))\nwriteFileSync(process.env.MARKER, String(process.pid))\nexport const run = () => new Promise(() => {})\n",
  )

  write(
    'apps/tours/api/dist/interrupts.js',
    "import { writeFileSync } from 'node:fs'\nconst ready = () => writeFileSync(process.env.MARKER, 'ready')\nexport const cleans = () => new Promise((r) => { process.on('SIGINT', () => setTimeout(r, 200, 'cleaned')); ready() })\nexport const stubborn = () => new Promise(() => { process.on('SIGINT', () => {}); ready() })\n",
  )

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
    [['callback'], 'Error', 'return a promise'],
    [['succeed'], 'Error', 'return a promise'],
    [['oddError'], '7', 'object'],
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

  it('takes a SIGINT that arrives twice at once as one, and a later one as the order to stop', async () => {
    const child = start(['tours', 'cleans', '--yes', '--json'])
    const finished = collect(child)
    const stubborn = start(['tours', 'stubborn', '--yes', '--json'], { MARKER: `${marker}-2` })
    const stopped = collect(stubborn)

    await waitFor(() => {
      return [marker, `${marker}-2`].every((file) => {
        return existsSync(file) && readFileSync(file, 'utf8').endsWith('ready')
      })
    })

    for (const target of [child, child, stubborn]) {
      target.kill('SIGINT')

      // Signals sent back to back merge into one.
      await new Promise((resolve) => {
        setTimeout(resolve, 10)
      })
    }

    expect(json(await finished)).toMatchObject({ ok: true, result: 'cleaned' })

    await new Promise((resolve) => {
      setTimeout(resolve, 700)
    })

    stubborn.kill('SIGINT')

    expect((await stopped).code).toBe(130)
  })

  it('lets the handler finish when the reader of its output goes away', async () => {
    const child = start(['tours', 'chatty', '--yes', '--json'])

    child.stderr.once('data', () => {
      child.stderr.destroy()
    })

    await expect(
      waitFor(() => {
        return existsSync(marker) && readFileSync(marker, 'utf8') === 'finished'
      }),
    ).resolves.toBeUndefined()
  })

  it('exits when the handler replaced the output streams', async () => {
    expect(json(await run(['tours', 'silenced', '--yes']))).toMatchObject({ ok: true, result: 'ok' })
  })

  it('warns past the timeout, lets the handler finish and exits 0', async () => {
    const result = await run(['tours', 'slow', '--yes'], { DEV_SERVER_TIMEOUT_MS: '50' })

    expect(result.code, result.stderr).toBe(0)
    expect(json(result)).toMatchObject({ ok: true, result: 'done', exceededTimeout: true })
    expect(result.stderr).toContain('passed its 0.05s timeout')
  })

  it.each([
    ['hangs', 'SIGTERM', 143],
    ['hangs', 'SIGINT', 130],
    ['hangs', 'SIGKILL', null],
    ['trapped', 'SIGTERM', 143],
  ] as const)('leaves no process of %s after %s to the CLI', async (name, signal, code) => {
    const child = start(['tours', name, '--yes', '--json'])
    const finished = collect(child)

    await waitFor(() => {
      return existsSync(marker) && readFileSync(marker, 'utf8') !== ''
    })

    const pid = handlerPid()

    child.kill(signal)

    const result = await finished

    expect(result.code).toBe(code)
    // Only SIGKILL leaves no time for the document.
    if (code !== null) expect(json(result)).toMatchObject({ ok: false, error: { name: 'Interrupted' } })

    await waitFor(() => {
      return !hasProcess(pid)
    })
  })
})
