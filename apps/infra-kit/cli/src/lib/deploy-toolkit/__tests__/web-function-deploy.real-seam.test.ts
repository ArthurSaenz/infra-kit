import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { createDeployToolkit, defaultToolkitDeps } from '../deploy-toolkit'

// The real executor (spawn/execFile), real esbuild and real zip; only aws, curl, pnpm and git are stub
// scripts on PATH. A fake executor alone would hide an argv or a file the real binaries never see.

const execFileAsync = promisify(execFile)

const BUILD_ID = 'abcdef123456'
const ENV_SECRET = 'env-secret-value-77'
const ACCESS_KEY = 'AKIAFAKEACCESSKEY01'
const SECRET_KEY = 'fake-secret-access-key-99'
const SESSION_TOKEN = 'fake-session-token-55'

let work: string

beforeEach(async () => {
  work = await fs.mkdtemp(path.join(os.tmpdir(), 'web-function-seam-'))
})

afterEach(async () => {
  await fs.rm(work, { recursive: true, force: true })
})

const writeFile = async (file: string, content: string, mode = 0o644) => {
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, content, { mode })
}

/** Each stub appends its argv to `argv.log`; aws keeps a copy of the uploaded zip for the test to list. */
const writeStubs = async (bin: string, argvLog: string, keep: string) => {
  // One line per call: curl's --write-out argument holds a newline.
  const record = `printf '%s' "$(basename "$0") $*" | tr '\\n' ' ' >> '${argvLog}'; printf '\\n' >> '${argvLog}'\n`

  await writeFile(
    path.join(bin, 'aws'),
    `#!/bin/sh
${record}case "$1 $2" in
  "s3 cp") cp "$3" '${keep}/web.zip' ;;
  "s3api head-object") echo v-1 ;;
  "lambda-web create-web-function-revision") echo rev-new ;;
  "lambda-web get-web-function-endpoint") echo '[{"revisionId":"rev-old","weight":100}]' ;;
  "lambda-web get-web-function") echo '{}' ;;
  "configure export-credentials") echo '{"Version":1,"AccessKeyId":"${ACCESS_KEY}","SecretAccessKey":"${SECRET_KEY}","SessionToken":"${SESSION_TOKEN}"}' ;;
esac
exit 0
`,
    0o755,
  )
  await writeFile(path.join(bin, 'curl'), `#!/bin/sh\n${record}printf '{"buildId":"${BUILD_ID}"}\\n200'\n`, 0o755)
  await writeFile(path.join(bin, 'pnpm'), `#!/bin/sh\n${record}exit 0\n`, 0o755)
  await writeFile(path.join(bin, 'git'), `#!/bin/sh\n${record}echo ${BUILD_ID}\n`, 0o755)
}

const writeApp = async (root: string) => {
  const app = path.join(root, 'apps', 'web', 'api')

  await writeFile(path.join(app, 'package.json'), JSON.stringify({ name: 'web-api' }))
  await writeFile(path.join(app, 'src', 'controllers_server', 'routes.ts'), "export const routes = ['/__health']\n")
  await writeFile(
    path.join(app, 'src', 'controllers_server', 'server.ts'),
    "import { routes } from './routes'\n\ndeclare const __BUILD_ID__: string\n\nconsole.log(__BUILD_ID__, routes)\n",
  )
}

describe('deployBackendWebFunction against real binaries', () => {
  it('runs the chain through spawn/execFile with real esbuild and zip, logging no secret', async () => {
    const root = path.join(work, 'repo')
    const bin = path.join(work, 'bin')
    const keep = path.join(work, 'keep')
    const argvLog = path.join(work, 'argv.log')

    await fs.mkdir(keep, { recursive: true })
    await writeStubs(bin, argvLog, keep)
    await writeApp(root)

    const logs: string[] = []

    // No AWS keys in the environment: the probe takes the export-credentials path, as a laptop deploy does.
    const toolkit = createDeployToolkit({
      root,
      service: 'web-be',
      scriptDir: 'apps/web/api',
      env: { PATH: `${bin}:/usr/bin:/bin`, HOME: work },
      deps: {
        ...defaultToolkitDeps,
        log: (line) => {
          logs.push(line)
        },
      },
    })

    await toolkit.deployBackendWebFunction({
      stage: 'dev',
      functionName: 'web-dev',
      bucket: 'code-bucket',
      executionRoleArn: 'arn:aws:iam::1:role/web',
      probeDomain: 'probe.example.com',
      logGroup: '/aws/web/dev',
      region: 'eu-west-1',
      publicEndpoint: 'public',
      environment: { DB_PASSWORD: ENV_SECRET },
      timeoutSeconds: 30,
    })

    const argv = (await fs.readFile(argvLog, 'utf-8')).trim().split('\n')

    const prefixes = [
      'aws lambda-web get-web-function --function-name web-dev',
      'git rev-parse --short=12 HEAD',
      'pnpm install --frozen-lockfile',
      'pnpm exec turbo build --filter=web-api... --env-mode=loose',
      'aws s3 cp',
      'aws s3api head-object',
      'aws lambda-web create-web-function-revision',
      'aws lambda-web wait web-function-revision-active',
      'aws lambda-web update-web-function-endpoint --function-name web-dev --endpoint-name probe',
      'aws lambda-web wait web-function-endpoint-updated --function-name web-dev --endpoint-name probe',
      'aws configure export-credentials --format process',
      'curl',
      'aws lambda-web get-web-function-endpoint --function-name web-dev --endpoint-name public',
      'aws lambda-web update-web-function-endpoint --function-name web-dev --endpoint-name public',
      'aws lambda-web wait web-function-endpoint-updated --function-name web-dev --endpoint-name public',
    ]

    // A line that matches its prefix collapses to it, so a mismatch shows the full argv in the diff.
    expect(
      argv.map((line, index) => {
        const prefix = prefixes[index]

        return prefix !== undefined && line.startsWith(prefix) ? prefix : line
      }),
    ).toEqual(prefixes)

    const { stdout } = await execFileAsync('unzip', ['-Z1', path.join(keep, 'web.zip')])

    expect(stdout.trim().split('\n').sort()).toEqual(['index.js', 'index.js.map', 'package.json'])
    expect(logs).toContain('public endpoint public currently serves rev-old')

    const everything = [...argv, ...logs].join('\n')

    for (const secret of [ENV_SECRET, ACCESS_KEY, SECRET_KEY, SESSION_TOKEN]) {
      expect(everything).not.toContain(secret)
    }
  })
})
