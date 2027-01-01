import { Buffer } from 'node:buffer'
import process from 'node:process'
import { $ } from 'zx'

import { matchesEnvConfig, resolveDopplerConfig } from 'src/lib/doppler-token-config'
import { extractStderr } from 'src/lib/errors/operation-error'

import {
  DopplerAuthError,
  buildDopplerNotFoundMessage,
  classifyDopplerAuthFailure,
  classifyDopplerFailure,
} from './doppler-errors'
import { getDopplerProject, getIndependentConfigs } from './doppler-project'
import { resolveEnvToken } from './token-resolver'

/** The payload's own account of where it came from — what {@link assertTokenScope} reads. */
const DOPPLER_CONFIG_KEY = 'DOPPLER_CONFIG'
const DOPPLER_ENVIRONMENT_KEY = 'DOPPLER_ENVIRONMENT'

/**
 * Cap the Doppler stdout we're willing to accept. A well-formed env bundle is
 * O(10 KB); megabytes would indicate a service regression or the wrong stream
 * being captured, and we don't want to write that to disk or source it.
 */
export const DOPPLER_MAX_OUTPUT_BYTES = 1024 * 1024

/**
 * Hard upper bound for the Doppler subprocess. Well under zx's default so a
 * hung call surfaces quickly instead of blocking an interactive shell.
 */
const DOPPLER_DOWNLOAD_TIMEOUT_MS = 30_000

/**
 * Doppler env vars we refuse to inherit into the download child. SPIKE-0 Q5: an inherited
 * `DOPPLER_TOKEN` OVERRIDES everything else the CLI would use — and `env-load` itself exports a whole
 * Doppler project into the shell, so a project that happens to hold a secret named `DOPPLER_TOKEN`
 * would silently hijack the NEXT download. `DOPPLER_PROJECT` / `DOPPLER_CONFIG` are scrubbed for the
 * same reason: they are the payload's own scope evidence, and an inherited copy could shadow the
 * `--project` / `--config` we pass in argv.
 */
const INHERITED_DOPPLER_VARS = ['DOPPLER_TOKEN', 'DOPPLER_PROJECT', 'DOPPLER_CONFIG'] as const

/**
 * The child environment for `doppler secrets download`: the caller's env with the inherited Doppler
 * vars scrubbed and OUR resolved token set explicitly.
 *
 * The token travels by ENV, never by argv: `ps` shows argv to every user on the box, and
 * `commandEcho` prints option values back to the terminal. Pure (takes the base env) so the scrub is
 * unit-testable without touching `process.env`.
 *
 * @example
 * buildDopplerChildEnv('dp.st.x', { PATH: '/bin', DOPPLER_CONFIG: 'prod' })
 * // => { PATH: '/bin', DOPPLER_TOKEN: 'dp.st.x' }   (DOPPLER_CONFIG dropped)
 */
export const buildDopplerChildEnv = (token: string, baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv => {
  const childEnv: NodeJS.ProcessEnv = { ...baseEnv }

  for (const name of INHERITED_DOPPLER_VARS) {
    delete childEnv[name]
  }

  childEnv.DOPPLER_TOKEN = token

  return childEnv
}

/**
 * One environment's secrets, downloaded with the token stored for it — `env-load`'s own fetch, for a
 * caller that needs a few values of an env without loading the whole env into a shell.
 */
export const downloadEnvSecrets = async (env: string): Promise<Map<string, string>> => {
  return new Map(await downloadDopplerSecrets(await getDopplerProject(), env))
}

interface DownloadWithTokenOptions {
  token: string
  project: string
  config: string
}

/** The raw JSON of `doppler secrets download`. A failure passes through: each caller words its own. */
export const downloadWithToken = async ({ token, project, config }: DownloadWithTokenOptions): Promise<string> => {
  const prevQuiet = $.quiet

  $.quiet = true

  try {
    const result = await $({
      env: buildDopplerChildEnv(token),
    })`doppler secrets download --no-file --format json --project ${project} --config ${config}`.timeout(
      DOPPLER_DOWNLOAD_TIMEOUT_MS,
    )

    return result.stdout
  } finally {
    $.quiet = prevQuiet
  }
}

export const downloadDopplerSecrets = async (project: string, env: string): Promise<Array<[string, string]>> => {
  const { token } = await resolveEnvToken(env)
  const config = resolveDopplerConfig(env, token)
  const independentConfigs = await getIndependentConfigs(env)

  const stdout = await downloadWithToken({ token, project, config }).catch((error: unknown) => {
    throw translateDopplerDownloadError(error, project, env)
  })

  assertDopplerOutputSize(stdout)

  const pairs = parseDopplerSecretsJson(stdout)

  assertTokenScope(pairs, { env, config, independentConfigs })

  return pairs
}

/** One value of a downloaded payload, or `undefined` when Doppler did not send the key. */
export const readPayloadValue = (pairs: Array<[string, string]>, name: string): string | undefined => {
  return pairs.find(([key]) => {
    return key === name
  })?.[1]
}

export interface TokenScope {
  /** The environment the token is stored under. */
  env: string
  /** The config that was requested — the one the token names. */
  config: string
  independentConfigs: readonly string[]
}

/**
 * Refuse a payload that does not belong to `env`. This is THE guard against another environment's token:
 * the download asks for whatever config the token opens, so Doppler has nothing to refuse.
 *
 * Without `DOPPLER_CONFIG` in the payload the requested config stands in for it — Doppler answered for that
 * one. A token that names no config was requested as `env` itself, so it still loads: failing closed there
 * would blank every developer's shell at once the day Doppler changes what it injects.
 *
 * @example
 * const scope = { env: 'dev', config: 'dev_local', independentConfigs: [] }
 * assertTokenScope([['DOPPLER_CONFIG', 'dev_local'], ['DOPPLER_ENVIRONMENT', 'dev']], scope) // ok: a branch of dev
 * assertTokenScope([['DOPPLER_CONFIG', 'prod'], ['DOPPLER_ENVIRONMENT', 'prod']], scope)     // throws
 */
export const assertTokenScope = (
  pairs: Array<[string, string]>,
  { env, config: requested, independentConfigs }: TokenScope,
): void => {
  const config = readPayloadValue(pairs, DOPPLER_CONFIG_KEY) ?? requested
  const dopplerEnvironment = readPayloadValue(pairs, DOPPLER_ENVIRONMENT_KEY)

  if (matchesEnvConfig({ env, config, dopplerEnvironment, independentConfigs })) return

  // A DopplerAuthError, not a plain Error: this IS an auth failure, and callers classify by TYPE
  // (`matchesEnvAuthFailure`), so a plain Error would read as transient.
  throw new DopplerAuthError(
    env,
    null,
    `The service token for env "${env}" opens Doppler config "${config}", which is neither "${env}" nor a branch of it. ` +
      `Refusing to use another environment's secrets.\n` +
      `Fix: run \`infra-kit env-token-set ${env}\` with a token for "${env}". If "${env}" is meant to read "${config}", ` +
      `list it in infra-kit.json: envManagement.config.independentConfigs.${env}.`,
  )
}

/**
 * Turn a raw `doppler secrets download` failure into an actionable error. An AUTH-class failure (the
 * token is invalid, revoked, or mis-scoped) becomes a {@link DopplerAuthError} carrying the
 * env-token-set message; a recognized project/config not-found points at the exact infra-kit.json
 * field. Anything else — network, timeout — is rethrown untouched so it degrades to the existing
 * behavior, never worse.
 *
 * This is THE boundary where Doppler's raw stderr is read: the markers exist only here, and the
 * classification leaves as a TYPE (`DopplerAuthError`), never as prose for a downstream module to
 * re-parse. Exported so a seam test can drive the REAL error a caller sees.
 *
 * @example
 * translateDopplerDownloadError({ stderr: 'Doppler Error: Invalid Auth token' }, 'p', 'dev')
 * // => DopplerAuthError { authKind: 'revoked', message: '… `infra-kit env-token-set <env>` …' }
 * translateDopplerDownloadError(new Error('connect ETIMEDOUT'), 'p', 'dev')
 * // => the same Error, untouched
 */
// Why a type and not prose: a caller that text-matched the raw Doppler markers on the error this
// function had already rewritten found them long gone, and a revoked token went silent.
//
// The not-found message no longer lists the AVAILABLE names: `listDopplerProjects` /
// `listDopplerConfigs` require an ACCOUNT login, which token-only auth deleted, so that probe
// could only ever return `null` now. `buildDopplerNotFoundMessage` already treats `null` as
// "couldn't tell" and omits the suggestion line rather than misreporting "none exist".
export const translateDopplerDownloadError = (error: unknown, project: string, config: string): Error => {
  const stderr = extractStderr(error) ?? (error instanceof Error ? error.message : String(error))
  const kind = classifyDopplerFailure(stderr)

  if (kind === 'auth') return new DopplerAuthError(config, classifyDopplerAuthFailure(stderr))

  if (kind === 'unknown') return error instanceof Error ? error : new Error(String(error))

  return new Error(buildDopplerNotFoundMessage({ kind, project, config, available: null }))
}

export const assertDopplerOutputSize = (stdout: string): void => {
  const bytes = Buffer.byteLength(stdout, 'utf-8')

  if (bytes > DOPPLER_MAX_OUTPUT_BYTES) {
    throw new Error(
      `doppler returned unexpectedly large output (${bytes} bytes > ${DOPPLER_MAX_OUTPUT_BYTES}) — refusing to write to disk`,
    )
  }
}

/** A valid POSIX env-var name: a letter or underscore, then word characters. */
const ENV_VAR_NAME_PATTERN = /^[A-Z_]\w*$/i

/**
 * Parse the `doppler secrets download --format json` output (a flat
 * `{"KEY":"value"}` map) into ordered `[key, value]` pairs, validating the shape
 * and every name/value. Values are returned RAW — callers must single-quote them
 * before emitting shell (an unquoted `a$(cmd)b` would execute on `source`).
 *
 * @example
 * parseDopplerSecretsJson('{"FOO":"bar","BAZ":"a$(x)"}')
 * // => [['FOO', 'bar'], ['BAZ', 'a$(x)']]
 */
export const parseDopplerSecretsJson = (stdout: string): Array<[string, string]> => {
  let parsed: unknown

  try {
    parsed = JSON.parse(stdout)
  } catch {
    // The length only, never an excerpt: output that fails to parse can still BE the secrets (a notice
    // printed ahead of the JSON), and this message reaches the terminal, `--json` and agent transcripts.
    throw new Error(`doppler returned non-JSON output for env-load (${stdout.length} characters)`)
  }

  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('doppler returned unexpected JSON shape for env-load (expected an object of KEY: value pairs)')
  }

  const pairs: Array<[string, string]> = []

  for (const [key, value] of Object.entries(parsed)) {
    if (!ENV_VAR_NAME_PATTERN.test(key)) {
      throw new Error(
        `doppler returned an invalid env var name for env-load (got: ${JSON.stringify(key.slice(0, 80))})`,
      )
    }

    if (typeof value !== 'string') {
      throw new TypeError(`doppler returned a non-string value for "${key}" (got ${typeof value})`)
    }

    pairs.push([key, value])
  }

  if (pairs.length === 0) {
    throw new Error('doppler returned empty output for env-load')
  }

  return pairs
}
