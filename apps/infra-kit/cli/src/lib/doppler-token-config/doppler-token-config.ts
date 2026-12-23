/** The one name production has in infra-kit, whichever Doppler config its stored token opens. */
export const PROD_ENV = 'prod'

/** What the read-only production token was stored under before every environment could hold a token for another config. */
export const RETIRED_PROD_NAME = 'prod_observability'

/** `dp.st.<config>.<secret>` — anchored to four segments, so a token without a config never yields its secret. */
const SERVICE_TOKEN_PATTERN = /^dp\.st\.([\w-]+)\.[^.]+$/

/**
 * The Doppler config a service token names in its own text, or `null` when it names none. Safe to
 * print: it is the config name, never the secret part.
 *
 * @example
 * readTokenConfig('dp.st.dev_local.xxxx') // => 'dev_local'
 * readTokenConfig('dp.st.xxxx')           // => null
 */
export const readTokenConfig = (token: string): string | null => {
  return SERVICE_TOKEN_PATTERN.exec(token)?.[1] ?? null
}

/**
 * The Doppler config to ask for when loading `env` with `token`: the one the token opens. It decides only
 * what is REQUESTED — whether `env` may hold that config is {@link matchesEnvConfig}'s answer.
 *
 * @example
 * resolveDopplerConfig('dev', 'dp.st.dev_local.xxxx') // => 'dev_local'
 * resolveDopplerConfig('dev', 'dp.st.xxxx')           // => 'dev'
 */
export const resolveDopplerConfig = (env: string, token: string): string => {
  return readTokenConfig(token) ?? env
}

export interface EnvConfigMatch {
  env: string
  config: string
  /** The Doppler environment the config belongs to, when Doppler reported it. */
  dopplerEnvironment: string | undefined
  /** Configs of OTHER Doppler environments this project lets `env` hold (`infra-kit.json`). */
  independentConfigs: readonly string[]
}

/**
 * May `env` hold a token for `config`? Yes for the environment's own config, for a branch config of it, and
 * for an independent config the project lists. Anything else is another environment's token.
 *
 * @example
 * matchesEnvConfig({ env: 'dev', config: 'dev_local', dopplerEnvironment: 'dev', independentConfigs: [] })  // => true
 * matchesEnvConfig({ env: 'dev', config: 'prod', dopplerEnvironment: 'prod', independentConfigs: [] })      // => false
 */
export const matchesEnvConfig = ({ env, config, dopplerEnvironment, independentConfigs }: EnvConfigMatch): boolean => {
  return config === env || dopplerEnvironment === env || independentConfigs.includes(config)
}

/**
 * Refuse the retired environment name. Not an alias: where the stored `prod` token is a full one,
 * accepting the old name would load full production for someone who asked for the read-only config.
 */
export const assertCurrentEnvName = (env: string): void => {
  if (env !== RETIRED_PROD_NAME) return

  throw new Error(
    `"${RETIRED_PROD_NAME}" is not an environment name — use "${PROD_ENV}"; its stored token decides which Doppler config is read.`,
  )
}

/**
 * Move a token stored under the retired name to `prod`. An existing `prod` token wins.
 *
 * @example
 * foldRetiredProdName({ prod_observability: 'dp.st.prod_observability.x' })
 * // => { prod: 'dp.st.prod_observability.x' }
 */
export const foldRetiredProdName = (envs: Record<string, string>): Record<string, string> => {
  const { [RETIRED_PROD_NAME]: retired, ...current } = envs

  return retired === undefined ? envs : { [PROD_ENV]: retired, ...current }
}
