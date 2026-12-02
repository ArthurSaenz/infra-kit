import type { WebFunctionProbe } from '@slip-stream-kit/config'
import fs from 'node:fs/promises'
import path from 'node:path'

type Env = Record<string, string | undefined>

interface AwsCredentials {
  accessKeyId: string
  secretAccessKey: string
  sessionToken?: string
}

export interface WebFunctionProbeInput {
  probeDomain: string
  region: string
  /** A private temp dir the caller removes; the curl config with the keys is written into it. */
  dir: string
  env: Env
  /** Runs a command and resolves to its stdout; its output is never logged. */
  capture: (command: string, args: string[]) => Promise<string>
  log: (line: string) => void
}

/**
 * The keys curl signs with: the environment's (CI), else the profile's or SSO session's, which only
 * `aws configure export-credentials` turns into keys (a local deploy).
 *
 * @example
 * await resolveCredentials({ AWS_ACCESS_KEY_ID: 'AKIA…', AWS_SECRET_ACCESS_KEY: '…' }, capture) // => { accessKeyId: 'AKIA…', … }
 */
export const resolveCredentials = async (
  env: Env,
  capture: WebFunctionProbeInput['capture'],
): Promise<AwsCredentials> => {
  const { AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_SESSION_TOKEN } = env

  if (AWS_ACCESS_KEY_ID && AWS_SECRET_ACCESS_KEY) {
    return { accessKeyId: AWS_ACCESS_KEY_ID, secretAccessKey: AWS_SECRET_ACCESS_KEY, sessionToken: AWS_SESSION_TOKEN }
  }

  let exported: { AccessKeyId?: string; SecretAccessKey?: string; SessionToken?: string }

  try {
    exported = JSON.parse(await capture('aws', ['configure', 'export-credentials', '--format', 'process'])) as {
      AccessKeyId?: string
      SecretAccessKey?: string
      SessionToken?: string
    }
  } catch (error) {
    // The error text is the CLI's, never its stdout, so it holds no key.
    throw new Error(
      `the probe needs AWS keys: none in the environment, and aws configure export-credentials (AWS CLI >= 2.9) failed: ${(error as Error).message}`,
    )
  }

  if (!exported.AccessKeyId || !exported.SecretAccessKey) {
    throw new Error('aws configure export-credentials returned no AccessKeyId/SecretAccessKey')
  }

  return {
    accessKeyId: exported.AccessKeyId,
    secretAccessKey: exported.SecretAccessKey,
    sessionToken: exported.SessionToken,
  }
}

/**
 * A SigV4-signed curl through the probe endpoint. The keys go through a 0600 curl config file, because a
 * failed command is logged with its argv.
 *
 * @example
 * const probe = await createWebFunctionProbe({ probeDomain: 'probe.example.com', region: 'eu-west-1', dir, env, capture, log })
 * await probe.get('/__health') // => { status: 200, body: '{"buildId":"abcdef123456"}' }
 */
export const createWebFunctionProbe = async (input: WebFunctionProbeInput): Promise<WebFunctionProbe> => {
  const { probeDomain, region, dir, env, capture, log } = input
  const credentials = await resolveCredentials(env, capture)
  const configFile = path.join(dir, 'probe-curl.conf')

  const config = [
    `user = "${credentials.accessKeyId}:${credentials.secretAccessKey}"`,
    ...(credentials.sessionToken ? [`header = "X-Amz-Security-Token: ${credentials.sessionToken}"`] : []),
  ]

  await fs.writeFile(configFile, `${config.join('\n')}\n`, { mode: 0o600 })

  return {
    get: async (urlPath) => {
      // Lambda answers 403 to a signed request without X-Amz-Content-SHA256.
      const args = [
        '--silent',
        '--config',
        configFile,
        '--aws-sigv4',
        `aws:amz:${region}:lambda`,
        '-H',
        'X-Amz-Content-SHA256: UNSIGNED-PAYLOAD',
        '--write-out',
        '\n%{http_code}',
        `https://${probeDomain}${urlPath}`,
      ]

      log(`COMMAND: curl ${args.join(' ')}`)

      const output = await capture('curl', args)
      const split = output.lastIndexOf('\n')

      return { status: Number(output.slice(split + 1).trim()), body: output.slice(0, Math.max(split, 0)) }
    },
  }
}
