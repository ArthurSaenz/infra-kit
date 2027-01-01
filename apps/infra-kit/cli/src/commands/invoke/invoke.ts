import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { z } from 'zod'

import { discoverApiApps } from 'src/dev/discovery'
import type { DiscoveredApiApp } from 'src/dev/discovery'
import { INVOKE_SOURCE } from 'src/dev/invoke-protocol'
import { readTimeoutOverrideMs } from 'src/dev/lambda-context'
import { readServerlessManifest, splitHandler } from 'src/dev/serverless-manifest'
import type { ServerlessFunction, ServerlessManifest } from 'src/dev/serverless-manifest'
import { getProjectRoot } from 'src/integrations/git'
import { confirmOrExit } from 'src/lib/command-echo'
import { logger } from 'src/lib/logger'
import { defineMcpTool, textContent } from 'src/types'

import { invokeRefusal, refuseName } from './invoke-refusal'
import { runHandler } from './run-handler'
import type { HandlerRun } from './run-handler'
import { resolveTestEvent } from './test-event'
import type { TestEvent } from './test-event'

export interface InvokeArgs {
  app?: string
  function?: string
  /** Body of one SQS message, as JSON text. */
  body?: string
  /** Path of a JSON file with the whole event. */
  event?: string
  yes?: boolean
}

/** The Serverless Framework default, used when neither the function nor the provider sets one. */
const DEFAULT_TIMEOUT_S = 6

/** The longest delay `setTimeout` takes; a longer one fires at once. */
const MAX_TIMEOUT_MS = 2 ** 31 - 1

/** A value only the deploy can resolve. Literals, `${sls:…}` and `${self:…}` are the manifest's own. */
const EXTERNAL_VARIABLE = /\$\{(?:ssm|env|cf|param|s3)[(.:]/

/** Names the deploy would set from outside the manifest and the loaded env does not have. Names only, never a value. */
export const findMissingEnv = (
  manifest: ServerlessManifest,
  fn: ServerlessFunction,
  env: NodeJS.ProcessEnv,
): string[] => {
  return Object.entries({ ...manifest.environment, ...fn.environment }).flatMap(([name, value]) => {
    const isExternal = typeof value === 'string' ? EXTERNAL_VARIABLE.test(value) : typeof value === 'object'

    return isExternal && value !== null && env[name] === undefined ? [name] : []
  })
}

/** `DEV_SERVER_TIMEOUT_MS`, else the function's timeout, else the provider's, else the framework default. */
export const resolveTimeoutMs = (manifest: ServerlessManifest, fn: ServerlessFunction): number => {
  const seconds = [fn.timeout, manifest.timeout].find((value): value is number => {
    return typeof value === 'number' && value > 0
  })

  const override = readTimeoutOverrideMs() ?? 0

  return Math.min(override > 0 ? override : (seconds ?? DEFAULT_TIMEOUT_S) * 1000, MAX_TIMEOUT_MS)
}

const pickApp = (apps: DiscoveredApiApp[], name: string | undefined): DiscoveredApiApp => {
  const candidates = apps.filter((app) => {
    return app.runtime !== 'web'
  })

  if (candidates.length === 0) {
    throw invokeRefusal('no_lambdas', 'no apps/*/api has a serverless.yml', 'run it in a repo with Lambda functions')
  }

  const found = candidates.find((app) => {
    return app.name === name
  })

  return (
    found ??
    refuseName(
      'app',
      name,
      candidates.map((app) => {
        return app.name
      }),
    )
  )
}

const readManifest = (app: DiscoveredApiApp): ServerlessManifest => {
  try {
    return readServerlessManifest(app.path)
  } catch (error) {
    throw invokeRefusal('invalid_manifest', (error as Error).message, 'fix the file, then re-run')
  }
}

const pickFunction = (app: DiscoveredApiApp, manifest: ServerlessManifest, name: string | undefined) => {
  const names = manifest.functions.map((fn) => {
    return fn.name
  })

  if (names.length === 0) {
    throw invokeRefusal('no_lambdas', `${app.packageName} declares no functions`, 'pick an app that has functions')
  }

  const fn = manifest.functions.find((candidate) => {
    return candidate.name === name
  })

  return fn ?? refuseName('function', name, names)
}

/** The compiled handler module, checked before the confirmation so an approved run cannot fail on a missing build. */
const locateHandler = (app: DiscoveredApiApp, fn: ServerlessFunction) => {
  const { filepath, exportName } = splitHandler(fn.handler ?? '')

  if (filepath === '' || exportName === '') {
    throw invokeRefusal(
      'invalid_manifest',
      `"${fn.name}" has no usable handler (${fn.handler ?? 'none'})`,
      'write it as <file>.<export>',
    )
  }

  const modulePath = path.join(app.path, `${filepath}.js`)

  if (!fs.existsSync(modulePath)) {
    const build = `pnpm --filter ${app.packageName} run build`

    throw invokeRefusal('handler_not_built', `expected ${modulePath}`, `build it: ${build}`, { modulePath, build })
  }

  return { modulePath, exportName }
}

const describeEvent = (source: TestEvent['source']): string => {
  if (source.kind === 'file') return source.file
  if (source.kind === 'sqs') return `one SQS message ${source.body}`

  return source.input === undefined ? 'schedule' : `schedule input ${JSON.stringify(source.input)}`
}

interface InvokePlan {
  app: string
  packageName: string
  function: string
  handler: string
  event: TestEvent['source']
  env: string | null
  missingEnv: string[]
  timeoutMs: number
}

const formatPlan = (plan: InvokePlan): string => {
  const lines = [
    `${plan.packageName} ${plan.function} → ${plan.handler}`,
    `  env      ${plan.env ?? 'none loaded'}`,
    `  event    ${describeEvent(plan.event)}`,
    `  timeout  ${plan.timeoutMs / 1000}s`,
  ]

  if (plan.missingEnv.length > 0) lines.push(`  not set  ${plan.missingEnv.join(', ')}`)

  return lines.join('\n')
}

/** Items an SQS handler reports as failed: AWS delivers them again, so the run did not succeed. */
const readBatchItemFailures = (result: unknown): unknown[] => {
  const failures =
    typeof result === 'object' && result !== null && 'batchItemFailures' in result ? result.batchItemFailures : []

  return Array.isArray(failures) ? failures : []
}

const reportRun = (plan: InvokePlan, run: HandlerRun) => {
  const batchItemFailures = readBatchItemFailures(run.result)
  const ok = run.error === null && batchItemFailures.length === 0

  if (!ok) process.exitCode = run.signalExitCode ?? 1

  if (run.error !== null) logger.error(`${plan.function} failed: ${run.error.name}: ${run.error.message}`)
  else if (!ok) logger.error(`${plan.function} reported failed items: ${JSON.stringify(batchItemFailures)}`)
  else logger.info(`${plan.function} returned in ${run.durationMs}ms: ${JSON.stringify(run.result, null, 2)}`)

  const structuredContent = {
    app: plan.app,
    packageName: plan.packageName,
    function: plan.function,
    handler: plan.handler,
    env: plan.env,
    missingEnv: plan.missingEnv,
    ok,
    result: run.result,
    error: run.error,
    batchItemFailures,
    exceededTimeout: run.exceededTimeout,
    durationMs: run.durationMs,
  }

  return { content: textContent(JSON.stringify(structuredContent, null, 2)), structuredContent }
}

/**
 * Run one Lambda once, from `dist`, on the loaded env. The handler does real work there, so the command
 * previews the run and needs approval, and loads no handler code before it.
 */
export const invoke = async (args: InvokeArgs) => {
  const app = pickApp(discoverApiApps(await getProjectRoot()), args.app)
  const manifest = readManifest(app)
  const fn = pickFunction(app, manifest, args.function)
  const event = resolveTestEvent(fn, { body: args.body, eventFile: args.event })
  const { modulePath, exportName } = locateHandler(app, fn)

  const plan: InvokePlan = {
    app: app.name,
    packageName: app.packageName,
    function: fn.name,
    handler: fn.handler ?? '',
    event: event.source,
    env: process.env.INFRA_KIT_ENV ?? null,
    missingEnv: findMissingEnv(manifest, fn, process.env),
    timeoutMs: resolveTimeoutMs(manifest, fn),
  }

  logger.info(formatPlan(plan))

  const target = plan.env === null ? 'with no env loaded' : `on env "${plan.env}"`

  await confirmOrExit(args.yes, `Run ${plan.packageName} ${plan.function} ${target}?`, { plan })

  const run = await runHandler(
    {
      source: INVOKE_SOURCE,
      type: 'run',
      modulePath,
      exportName,
      functionName: fn.name,
      timeoutMs: plan.timeoutMs,
      event: event.payload,
    },
    {
      cwd: app.path,
      onTimeout: () => {
        logger.warn(
          `${fn.name} passed its ${plan.timeoutMs / 1000}s timeout. AWS stops it here; the local run continues. Ctrl-C stops it.`,
        )
      },
    },
  )

  return reportRun(plan, run)
}

export const invokeMcpTool = defineMcpTool({
  name: 'invoke',
  description:
    'Run one Lambda function of an app once, from its compiled dist, on the loaded env, and report its return value. A scheduled function gets a generated event; an SQS function needs body or event. It does the real work of the function, so it is confirm-gated.',
  requiresHumanConfirm: true,
  inputSchema: {
    app: z.string().optional().describe('App folder: apps/<app>/api. Unknown or omitted: refused with the choices.'),
    function: z.string().optional().describe('Function name, a key of `functions` in serverless.yml.'),
    body: z.string().optional().describe('JSON text of one SQS message body.'),
    event: z
      .string()
      .optional()
      .describe('Path of a JSON file with the whole event, relative to the working directory.'),
    yes: z.boolean().optional(),
  },
  outputSchema: {
    app: z.string(),
    packageName: z.string(),
    function: z.string(),
    handler: z.string(),
    env: z.string().nullable().describe('INFRA_KIT_ENV of the run; null when no env is loaded.'),
    missingEnv: z
      .array(z.string())
      .describe('Variables the deploy sets from outside serverless.yml and the env lacks.'),
    ok: z.boolean().describe('The handler returned and reported no failed batch items.'),
    result: z.unknown().describe('The handler’s return value; null when it returned nothing or failed.'),
    error: z.object({ name: z.string(), message: z.string() }).nullable(),
    batchItemFailures: z.array(z.unknown()).describe('SQS items the handler reported as failed.'),
    exceededTimeout: z.boolean().describe('The handler ran longer than its Lambda timeout; AWS would have stopped it.'),
    durationMs: z.number().describe('From the start of the child process to its exit.'),
  },
  handler: (params: InvokeArgs) => {
    return invoke(params)
  },
})
