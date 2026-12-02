import type {
  DeployBackendWebFunctionOptions,
  DeployHook,
  DeployHookContext,
  DeployRunOptions,
  DeployToolkit,
} from '@slip-stream-kit/config'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { resolveApp } from './deploy-toolkit'
import type { ToolkitDeps } from './deploy-toolkit'
import { WEB_FUNCTION_BUNDLE_FILES, bundleWebFunction } from './web-function-bundle'
import { createWebFunctionProbe } from './web-function-probe'
import { probeRevision, publishRevision, readEndpointRevision, routeEndpoint } from './web-function-revision'
import type { RevisionWeight, WebFunctionSteps } from './web-function-revision'

type Env = Record<string, string | undefined>

const SHORT_SHA_LENGTH = 12
const DEFAULT_RUNTIME = 'nodejs24.x'
const DEFAULT_PROBE_ENDPOINT = 'probe'

export interface WebFunctionDeployInput {
  root: string
  scriptDir: string | undefined
  env: Env
  deps: ToolkitDeps
  command: (description: string, file: string, args: string[], options?: DeployRunOptions) => Promise<void>
  aws: DeployToolkit['aws']
  capture: DeployToolkit['capture']
  retry: DeployToolkit['retry']
  hookContext: (stage: string, outDir: string, appDir: string) => DeployHookContext
  runHook: (label: string, hook: DeployHook | undefined, context: DeployHookContext) => Promise<void>
}

/** The revision's environment; the bundle ships its source map, which Node reads only with this flag. */
const revisionEnvironment = (environment: Record<string, string>) => {
  return { NODE_OPTIONS: '--enable-source-maps', ...environment }
}

const rollbackCommand = (functionName: string, endpointName: string, previous: RevisionWeight[]) => {
  return `aws lambda-web update-web-function-endpoint --function-name ${functionName} --endpoint-name ${endpointName} --revision-weights '${JSON.stringify(previous)}'`
}

/**
 * The composed Web Function deploy: preflight, install and build, preDeploy, bundle and zip, a new revision,
 * probe first, the public endpoint only after the probe passes.
 */
export const createDeployBackendWebFunction = (
  input: WebFunctionDeployInput,
): DeployToolkit['deployBackendWebFunction'] => {
  const { root, scriptDir, env, deps, command, aws, capture, retry, hookContext, runHook } = input
  const bundle = deps.bundle ?? bundleWebFunction

  const steps: WebFunctionSteps = {
    aws: (args) => {
      return aws(args)
    },
    awsCapture: async (args) => {
      deps.log(`COMMAND: aws ${args.join(' ')}`)

      try {
        return await deps.capture('aws', args, { cwd: root, env: { ...env, AWS_PAGER: '' } })
      } catch (error) {
        throw new Error(`aws ${args.slice(0, 2).join(' ')} failed: ${(error as Error).message}`)
      }
    },
    retry,
    log: deps.log,
  }

  // Fails before any build when the CLI has no lambda-web, the role may not read it, or it does not exist.
  const preflight = async (functionName: string) => {
    try {
      await steps.awsCapture(['lambda-web', 'get-web-function', '--function-name', functionName])
    } catch (error) {
      throw new Error(
        `Web Function ${functionName}: preflight failed (update the AWS CLI if it has no lambda-web command; the role needs lambda:GetWebFunction): ${(error as Error).message}`,
      )
    }
  }

  const build = async (options: DeployBackendWebFunctionOptions, app: string, buildId: string) => {
    const buildEnv = { ...env, BUILD_ID: buildId, ...options.buildEnv }

    await command('Install dependencies', 'pnpm', ['install', '--frozen-lockfile'], { env: buildEnv })
    await command(`Build ${app}`, 'pnpm', ['exec', 'turbo', 'build', `--filter=${app}...`, '--env-mode=loose'], {
      env: buildEnv,
    })
  }

  const bundleAndZip = async (appDir: string, buildId: string, dir: string) => {
    const outDir = path.join(dir, 'bundle')
    const zipFile = path.join(dir, 'web.zip')

    deps.log(`Bundling ${appDir} with buildId ${buildId}`)
    await bundle({ appDir, buildId, outDir })
    await command(
      'Zip the bundle',
      'zip',
      [
        '-qrj',
        zipFile,
        ...WEB_FUNCTION_BUNDLE_FILES.map((file) => {
          return path.join(outDir, file)
        }),
      ],
      { env },
    )

    return zipFile
  }

  const probeOrStop = async (
    options: DeployBackendWebFunctionOptions,
    revisionId: string,
    buildId: string,
    dir: string,
  ) => {
    const { functionName, publicEndpoint, probeEndpoint = DEFAULT_PROBE_ENDPOINT } = options

    try {
      const probe = await createWebFunctionProbe({
        probeDomain: options.probeDomain,
        region: options.region,
        dir,
        env,
        capture: (file, args) => {
          return capture(file, args, { env })
        },
        log: deps.log,
      })

      await probeRevision({ probe, buildId, verify: options.verify, retry: options.probeRetry }, steps)
    } catch (error) {
      throw new Error(
        `Web Function ${functionName}: revision ${revisionId} failed its health check; endpoint ${publicEndpoint} was NOT changed. Endpoint ${probeEndpoint} still points at ${revisionId}. Cause: ${(error as Error).message}`,
      )
    }
  }

  const routePublic = async (options: DeployBackendWebFunctionOptions, revisionId: string) => {
    const { functionName, publicEndpoint: endpointName } = options
    const previous = await readEndpointRevision({ functionName, endpointName }, steps)

    const serving = previous.map((weight) => {
      return weight.revisionId
    })

    deps.log(`public endpoint ${endpointName} currently serves ${serving.join(', ') || 'no revision'}`)

    try {
      await routeEndpoint({ functionName, endpointName, revisionId }, steps)
    } catch (error) {
      const rollback =
        previous.length > 0 ? ` Roll back with: ${rollbackCommand(functionName, endpointName, previous)}` : ''

      throw new Error(
        `Web Function ${functionName}: routing endpoint ${endpointName} to revision ${revisionId} failed: ${(error as Error).message}.${rollback}`,
      )
    }
  }

  return async (options) => {
    const { app, appPath } = await resolveApp(root, scriptDir, options)
    const { functionName, stage } = options

    await preflight(functionName)

    const buildId =
      options.buildId ?? (await capture('git', ['rev-parse', `--short=${SHORT_SHA_LENGTH}`, 'HEAD'])).trim()

    await build(options, app, buildId)

    const appDir = path.join(root, appPath)

    await runHook('Pre-deployment', options.preDeploy, hookContext(stage, root, appDir))

    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'infra-kit-web-'))

    try {
      const zipFile = await bundleAndZip(appDir, buildId, dir)

      const serviceConfig = {
        executionRoleArn: options.executionRoleArn,
        timeoutSeconds: options.timeoutSeconds,
        environmentVariables: revisionEnvironment(options.environment),
        // Terraform owns the group and its retention; the default one Lambda creates never expires.
        telemetryConfig: { loggingConfig: { logGroup: options.logGroup } },
      }

      const revisionId = await publishRevision(
        {
          bucket: options.bucket,
          functionName,
          buildId,
          zipFile,
          runtime: options.runtime ?? DEFAULT_RUNTIME,
          serviceConfig,
          dir,
        },
        steps,
      )

      await routeEndpoint(
        { functionName, endpointName: options.probeEndpoint ?? DEFAULT_PROBE_ENDPOINT, revisionId },
        steps,
      )
      await probeOrStop(options, revisionId, buildId, dir)
      await routePublic(options, revisionId)
      deps.log(`Web Function ${functionName}: revision ${revisionId} (${buildId}) serves ${options.publicEndpoint}`)
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  }
}
