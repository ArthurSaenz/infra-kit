import type { DeployBackendWebFunctionOptions } from '@slip-stream-kit/config'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { createDeployToolkit } from '../deploy-toolkit'
import type { ToolkitDeps } from '../deploy-toolkit'

const ENV_SECRET = 'env-secret-value-77'
const ACCESS_KEY = 'AKIAFAKEACCESSKEY01'
const SECRET_KEY = 'fake-secret-access-key-99'
const SESSION_TOKEN = 'fake-session-token-55'
const BUILD_ID = 'abcdef123456'

let root: string

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'web-function-deploy-'))
  await fs.mkdir(path.join(root, 'apps', 'web', 'api'), { recursive: true })
  await fs.writeFile(path.join(root, 'apps', 'web', 'api', 'package.json'), JSON.stringify({ name: 'web-api' }))
})

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true })
})

interface Options {
  health?: string
  publicRouteFails?: boolean
  env?: Record<string, string | undefined>
  deps?: Partial<ToolkitDeps>
}

const KEYS_ENV = { PATH: '/bin', AWS_ACCESS_KEY_ID: ACCESS_KEY, AWS_SECRET_ACCESS_KEY: SECRET_KEY }

/** The canned stdout of each captured command, by argv prefix. */
const answer = (line: string, health: string) => {
  const answers: [string, string][] = [
    ['git rev-parse', `${BUILD_ID}\n`],
    ['aws lambda-web get-web-function ', '{"functionName":"web-dev"}'],
    ['aws s3api head-object', 'v-1\n'],
    ['aws lambda-web create-web-function-revision', 'rev-new\n'],
    ['aws lambda-web get-web-function-endpoint', '[{"revisionId":"rev-old","weight":100}]'],
    [
      'aws configure export-credentials',
      JSON.stringify({ Version: 1, AccessKeyId: ACCESS_KEY, SecretAccessKey: SECRET_KEY, SessionToken: SESSION_TOKEN }),
    ],
    ['curl', health],
  ]

  const found = answers.find(([prefix]) => {
    return line.startsWith(prefix)
  })

  return found?.[1] ?? ''
}

const fake = (options: Options = {}) => {
  const { health = `{"buildId":"${BUILD_ID}"}\n200`, publicRouteFails = false, env = KEYS_ENV } = options
  const steps: string[] = []
  const logs: string[] = []
  const curlConfigs: { content: string; mode: number }[] = []

  const record = (command: string, args: string[]) => {
    const line = [command, ...args].join(' ')

    steps.push(line)

    return line
  }

  const deps: ToolkitDeps = {
    run: async (command, args) => {
      const line = record(command, args)

      if (
        publicRouteFails &&
        line.includes('update-web-function-endpoint') &&
        line.includes('--endpoint-name public')
      ) {
        throw new Error('exit 254')
      }
    },
    capture: async (command, args) => {
      const line = record(command, args)

      if (command === 'curl') {
        const file = args[args.indexOf('--config') + 1]!

        curlConfigs.push({ content: await fs.readFile(file, 'utf-8'), mode: (await fs.stat(file)).mode & 0o777 })
      }

      return answer(line, health)
    },
    sleep: async () => {},
    random: () => {
      return 0.5
    },
    log: (line) => {
      logs.push(line)
    },
    bundle: async ({ appDir, buildId, outDir }) => {
      steps.push(`bundle ${path.relative(root, appDir)} ${buildId}`)
      await fs.mkdir(outDir, { recursive: true })
    },
    ...options.deps,
  }

  const toolkit = createDeployToolkit({ root, service: 'web-be', scriptDir: 'apps/web/api', env, deps })

  return { toolkit, steps, logs, curlConfigs }
}

const OPTIONS: DeployBackendWebFunctionOptions = {
  stage: 'dev',
  functionName: 'web-dev',
  bucket: 'code-bucket',
  executionRoleArn: 'arn:aws:iam::1:role/web',
  probeDomain: 'probe.example.com',
  logGroup: '/aws/web/dev',
  region: 'eu-west-1',
  publicEndpoint: 'public',
  environment: { DB_PASSWORD: ENV_SECRET, STAGE: 'dev' },
  timeoutSeconds: 30,
  probeRetry: { attempts: 2 },
}

const indexOf = (steps: string[], prefix: string) => {
  return steps.findIndex((line) => {
    return line.startsWith(prefix)
  })
}

const publicRoutes = (steps: string[]) => {
  return steps.filter((line) => {
    return line.includes('update-web-function-endpoint') && line.includes('--endpoint-name public')
  })
}

describe('deployBackendWebFunction', () => {
  it('runs preflight, build, preDeploy, bundle, zip, publish, probe route, health, read public, public route in order', async () => {
    const { toolkit, steps } = fake()

    await toolkit.deployBackendWebFunction({
      ...OPTIONS,
      preDeploy: () => {
        steps.push('preDeploy')
      },
    })

    const order = [
      'aws lambda-web get-web-function --function-name web-dev',
      'git rev-parse --short=12 HEAD',
      'pnpm install --frozen-lockfile',
      'pnpm exec turbo build --filter=web-api... --env-mode=loose',
      'preDeploy',
      `bundle apps/web/api ${BUILD_ID}`,
      'zip -qrj',
      'aws s3 cp',
      'aws s3api head-object',
      'aws lambda-web create-web-function-revision',
      'aws lambda-web wait web-function-revision-active --function-name web-dev --revision-id rev-new',
      'aws lambda-web update-web-function-endpoint --function-name web-dev --endpoint-name probe --revision-weights [{"revisionId":"rev-new","weight":100}]',
      'aws lambda-web wait web-function-endpoint-updated --function-name web-dev --endpoint-name probe',
      'curl',
      'aws lambda-web get-web-function-endpoint --function-name web-dev --endpoint-name public',
      'aws lambda-web update-web-function-endpoint --function-name web-dev --endpoint-name public --revision-weights [{"revisionId":"rev-new","weight":100}]',
      'aws lambda-web wait web-function-endpoint-updated --function-name web-dev --endpoint-name public',
    ]

    const positions = order.map((prefix) => {
      return indexOf(steps, prefix)
    })

    expect(positions).not.toContain(-1)
    expect(positions).toEqual(
      [...positions].sort((a, b) => {
        return a - b
      }),
    )
    expect(steps).toHaveLength(order.length)

    const zip = steps[indexOf(steps, 'zip')]!.split(' ')

    expect(
      zip.slice(3).map((file) => {
        return path.basename(file)
      }),
    ).toEqual(['index.js', 'index.js.map', 'package.json'])
  })

  it('stops before the public endpoint when the buildId never matches, naming the revision', async () => {
    const { toolkit, steps } = fake({ health: '{"buildId":"old000000000"}\n200' })

    await expect(toolkit.deployBackendWebFunction(OPTIONS)).rejects.toThrow(
      'Web Function web-dev: revision rev-new failed its health check; endpoint public was NOT changed. Endpoint probe still points at rev-new.',
    )
    expect(publicRoutes(steps)).toEqual([])
    expect(indexOf(steps, 'aws lambda-web get-web-function-endpoint')).toBe(-1)
    expect(
      steps.filter((line) => {
        return line.startsWith('curl')
      }),
    ).toHaveLength(2)
  })

  it('stops before the public endpoint when verify throws', async () => {
    const { toolkit, steps } = fake()

    const failure = toolkit.deployBackendWebFunction({
      ...OPTIONS,
      verify: () => {
        return Promise.reject(new Error('catalog answered 500'))
      },
    })

    await expect(failure).rejects.toThrow(/revision rev-new failed its health check; endpoint public was NOT changed/)
    await expect(failure).rejects.toThrow(/catalog answered 500/)
    expect(publicRoutes(steps)).toEqual([])
  })

  it('prints the rollback command with the old revision when routing the public endpoint fails', async () => {
    const { toolkit, logs } = fake({ publicRouteFails: true })

    await expect(toolkit.deployBackendWebFunction(OPTIONS)).rejects.toThrow(
      `aws lambda-web update-web-function-endpoint --function-name web-dev --endpoint-name public --revision-weights '[{"revisionId":"rev-old","weight":100}]'`,
    )
    expect(logs).toContain('public endpoint public currently serves rev-old')
  })

  it('adds NODE_OPTIONS=--enable-source-maps, and keeps a caller value', async () => {
    const serviceConfigs: unknown[] = []

    const captureServiceConfig: Partial<ToolkitDeps> = {
      capture: async (command, args) => {
        const index = args.indexOf('--service-config')

        if (index >= 0) {
          serviceConfigs.push(JSON.parse(await fs.readFile(args[index + 1]!.replace('file://', ''), 'utf-8')))
        }

        return answer([command, ...args].join(' '), `{"buildId":"${BUILD_ID}"}\n200`)
      },
    }

    await fake({ deps: captureServiceConfig }).toolkit.deployBackendWebFunction(OPTIONS)
    await fake({ deps: captureServiceConfig }).toolkit.deployBackendWebFunction({
      ...OPTIONS,
      environment: { NODE_OPTIONS: '--max-old-space-size=512' },
    })

    expect(serviceConfigs).toEqual([
      {
        executionRoleArn: 'arn:aws:iam::1:role/web',
        timeoutSeconds: 30,
        environmentVariables: { NODE_OPTIONS: '--enable-source-maps', DB_PASSWORD: ENV_SECRET, STAGE: 'dev' },
        telemetryConfig: { loggingConfig: { logGroup: '/aws/web/dev' } },
      },
      expect.objectContaining({ environmentVariables: { NODE_OPTIONS: '--max-old-space-size=512' } }),
    ])
  })

  it('runs preDeploy with the repo root as outDir and the app inside it', async () => {
    const { toolkit } = fake()
    const contexts: { outDir: string; appDir: string; stage: string }[] = []

    await toolkit.deployBackendWebFunction({
      ...OPTIONS,
      preDeploy: ({ outDir, appDir, stage }) => {
        contexts.push({ outDir, appDir, stage })
      },
    })

    expect(contexts).toEqual([{ outDir: root, appDir: path.join(root, 'apps', 'web', 'api'), stage: 'dev' }])
  })

  it('signs with the environment keys through a 0600 curl config', async () => {
    const { toolkit, steps, curlConfigs } = fake()

    await toolkit.deployBackendWebFunction(OPTIONS)

    expect(indexOf(steps, 'aws configure export-credentials')).toBe(-1)
    expect(curlConfigs).toEqual([{ content: `user = "${ACCESS_KEY}:${SECRET_KEY}"\n`, mode: 0o600 }])
  })

  it('exports the profile credentials when the environment has no keys', async () => {
    const { toolkit, steps, curlConfigs } = fake({ env: { PATH: '/bin' } })

    await toolkit.deployBackendWebFunction(OPTIONS)

    expect(indexOf(steps, 'aws configure export-credentials --format process')).toBeGreaterThan(-1)
    expect(curlConfigs[0]!.content).toBe(
      `user = "${ACCESS_KEY}:${SECRET_KEY}"\nheader = "X-Amz-Security-Token: ${SESSION_TOKEN}"\n`,
    )
  })

  it('never logs a secret from the environment or the AWS keys, on success and on failure', async () => {
    const success = fake({ env: { ...KEYS_ENV, AWS_SESSION_TOKEN: SESSION_TOKEN } })
    const exported = fake({ env: { PATH: '/bin' }, health: '{"buildId":"old000000000"}\n200' })

    await success.toolkit.deployBackendWebFunction(OPTIONS)
    await exported.toolkit.deployBackendWebFunction(OPTIONS).catch(() => {})

    const logged = [...success.logs, ...exported.logs].join('\n')

    expect(logged).toContain('COMMAND: aws lambda-web create-web-function-revision')

    for (const secret of [ENV_SECRET, ACCESS_KEY, SECRET_KEY, SESSION_TOKEN]) {
      expect(logged).not.toContain(secret)
    }
  })

  it('removes its temp dir, the curl config and the config JSON files with it', async () => {
    let configDir = ''

    const { toolkit } = fake({
      deps: {
        bundle: async ({ outDir }) => {
          configDir = path.dirname(outDir)
          await fs.mkdir(outDir, { recursive: true })
        },
      },
      health: '{"buildId":"old000000000"}\n200',
    })

    await expect(toolkit.deployBackendWebFunction(OPTIONS)).rejects.toThrow('was NOT changed')
    await expect(fs.access(configDir)).rejects.toThrow()
  })

  it('fails before any build when the preflight cannot read the function', async () => {
    const steps: string[] = []

    const { toolkit } = fake({
      deps: {
        capture: async (command, args) => {
          steps.push([command, ...args].join(' '))

          throw new Error("aws: error: argument command: Invalid choice: 'lambda-web'")
        },
        run: async (command, args) => {
          steps.push([command, ...args].join(' '))
        },
      },
    })

    await expect(toolkit.deployBackendWebFunction(OPTIONS)).rejects.toThrow(
      /Web Function web-dev: preflight failed \(update the AWS CLI.*Invalid choice: 'lambda-web'/,
    )
    expect(steps).toEqual(['aws lambda-web get-web-function --function-name web-dev'])
  })
})
