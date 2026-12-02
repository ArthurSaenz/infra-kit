import type { DeployRetryOptions, DeployToolkit, WebFunctionProbe } from '@slip-stream-kit/config'
import fs from 'node:fs/promises'
import path from 'node:path'

// The internal steps of deployBackendWebFunction. Exported for its tests only: never on DeployToolkit,
// never from deploy-toolkit/index.ts, so no deploy.ts can re-grow its own chain from them.

const FULL_WEIGHT = 100

export const HEALTH_PATH = '/__health'

export interface RevisionWeight {
  revisionId: string
  weight: number
}

/** The side effects the steps use; the toolkit binds them to its deps. */
export interface WebFunctionSteps {
  /** Logs and runs an aws command; rejects on a non-zero exit. */
  aws: (args: string[]) => Promise<void>
  /** Logs and runs an aws command; resolves to its stdout. */
  awsCapture: (args: string[]) => Promise<string>
  retry: DeployToolkit['retry']
  log: (line: string) => void
}

export interface PublishRevisionInput {
  bucket: string
  functionName: string
  buildId: string
  zipFile: string
  runtime: string
  serviceConfig: object
  /** The deploy's private temp dir: the config JSON files go there, never into argv. */
  dir: string
}

/** Writes `value` as a 0600 JSON file and returns its `file://` argument. */
const jsonArgument = async (dir: string, name: string, value: object) => {
  const file = path.join(dir, name)

  await fs.writeFile(file, JSON.stringify(value), { mode: 0o600 })

  return `file://${file}`
}

/**
 * S3 upload, the object's version, a new revision on it, and the wait until it is active.
 *
 * @example
 * await publishRevision({ bucket, functionName: 'web-dev', buildId: 'abcdef123456', zipFile, runtime: 'nodejs24.x', serviceConfig, dir }, steps)
 * // => 'rev-1'
 */
export const publishRevision = async (input: PublishRevisionInput, steps: WebFunctionSteps): Promise<string> => {
  const { bucket, functionName, buildId, zipFile, runtime, serviceConfig, dir } = input
  const key = `${functionName}/${buildId}-${Date.now()}.zip`

  await steps.aws(['s3', 'cp', zipFile, `s3://${bucket}/${key}`])

  const versionId = (
    await steps.awsCapture([
      's3api',
      'head-object',
      '--bucket',
      bucket,
      '--key',
      key,
      '--query',
      'VersionId',
      '--output',
      'text',
    ])
  ).trim()

  const buildConfig = { codeConfig: { s3Object: { bucket, key, versionId } }, runtimeConfig: { runtime } }

  const revisionId = (
    await steps.awsCapture([
      'lambda-web',
      'create-web-function-revision',
      '--function-name',
      functionName,
      '--description',
      buildId,
      '--build-config',
      await jsonArgument(dir, 'build-config.json', buildConfig),
      '--service-config',
      await jsonArgument(dir, 'service-config.json', serviceConfig),
      '--query',
      'revisionId',
      '--output',
      'text',
    ])
  ).trim()

  await steps.aws([
    'lambda-web',
    'wait',
    'web-function-revision-active',
    '--function-name',
    functionName,
    '--revision-id',
    revisionId,
  ])

  return revisionId
}

export interface EndpointInput {
  functionName: string
  endpointName: string
}

/** Sends all of an endpoint's traffic to one revision and waits until the endpoint is updated. */
export const routeEndpoint = async (
  { functionName, endpointName, revisionId }: EndpointInput & { revisionId: string },
  steps: WebFunctionSteps,
): Promise<void> => {
  await steps.aws([
    'lambda-web',
    'update-web-function-endpoint',
    '--function-name',
    functionName,
    '--endpoint-name',
    endpointName,
    '--revision-weights',
    JSON.stringify([{ revisionId, weight: FULL_WEIGHT }]),
  ])
  await steps.aws([
    'lambda-web',
    'wait',
    'web-function-endpoint-updated',
    '--function-name',
    functionName,
    '--endpoint-name',
    endpointName,
  ])
}

/**
 * The revisions an endpoint serves now, for the log and the rollback command.
 *
 * @example
 * await readEndpointRevision({ functionName: 'web-dev', endpointName: 'public' }, steps) // => [{ revisionId: 'rev-0', weight: 100 }]
 */
export const readEndpointRevision = async (
  { functionName, endpointName }: EndpointInput,
  steps: WebFunctionSteps,
): Promise<RevisionWeight[]> => {
  const output = await steps.awsCapture([
    'lambda-web',
    'get-web-function-endpoint',
    '--function-name',
    functionName,
    '--endpoint-name',
    endpointName,
    '--query',
    'revisionWeights',
    '--output',
    'json',
  ])

  const parsed = JSON.parse(output) as RevisionWeight[] | null

  return Array.isArray(parsed) ? parsed : []
}

export interface ProbeRevisionInput {
  probe: WebFunctionProbe
  buildId: string
  verify?: (probe: WebFunctionProbe) => Promise<void>
  retry?: DeployRetryOptions
}

const assertHealthy = async (probe: WebFunctionProbe, buildId: string) => {
  const { status, body } = await probe.get(HEALTH_PATH)

  if (status < 200 || status >= 300) throw new Error(`${HEALTH_PATH} answered ${status}`)

  let reported: string | undefined

  try {
    reported = (JSON.parse(body) as { buildId?: string }).buildId
  } catch {
    throw new Error(`${HEALTH_PATH} answered a body that is not JSON`)
  }

  if (reported !== buildId) throw new Error(`probe reports buildId ${reported}, expected ${buildId}`)
}

/**
 * Retries until the probe endpoint serves the new build, then the caller's own check. An Active revision
 * may still run a server that never listens, so the gate is the buildId baked into the bundle.
 */
export const probeRevision = async (input: ProbeRevisionInput, steps: WebFunctionSteps): Promise<void> => {
  const { probe, buildId, verify, retry } = input

  await steps.retry(
    'probe the new revision',
    async () => {
      await assertHealthy(probe, buildId)
      await verify?.(probe)
    },
    retry,
  )
}
