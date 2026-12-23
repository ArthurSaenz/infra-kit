/** The one name production has in infra-kit, whichever Doppler config its stored token opens. */
export const PROD_ENV = 'prod'

/** The read-only production config. A Doppler name only — never an environment name in infra-kit. */
export const PROD_OBSERVABILITY_CONFIG = 'prod_observability'

/** `dp.st.<config>.<secret>` — anchored to four segments, so a token without a config never yields its secret. */
const SERVICE_TOKEN_PATTERN = /^dp\.st\.([\w-]+)\.[^.]+$/

/**
 * The Doppler config a service token names in its own text, or `null` when it names none. Safe to
 * print: it is the config name, never the secret part.
 *
 * @example
 * readTokenConfig('dp.st.prod_observability.xxxx') // => 'prod_observability'
 * readTokenConfig('dp.st.xxxx')                    // => null
 */
export const readTokenConfig = (token: string): string | null => {
  return SERVICE_TOKEN_PATTERN.exec(token)?.[1] ?? null
}

/**
 * The Doppler config to ask for when loading `env` with `token`. The two names are the same except for
 * `prod`, whose token may open the read-only config instead. Any other mismatch keeps `env`, so Doppler
 * refuses the mis-scoped token.
 *
 * @example
 * resolveDopplerConfig('prod', 'dp.st.prod_observability.xxxx') // => 'prod_observability'
 * resolveDopplerConfig('prod', 'dp.st.dev.xxxx')                // => 'prod'
 */
export const resolveDopplerConfig = (env: string, token: string): string => {
  const opensObservability = env === PROD_ENV && readTokenConfig(token) === PROD_OBSERVABILITY_CONFIG

  return opensObservability ? PROD_OBSERVABILITY_CONFIG : env
}

/**
 * Refuse the retired environment name. Not an alias: where the stored `prod` token is a full one,
 * accepting the old name would load full production for someone who asked for the read-only config.
 */
export const assertCurrentEnvName = (env: string): void => {
  if (env !== PROD_OBSERVABILITY_CONFIG) return

  throw new Error(
    `"${PROD_OBSERVABILITY_CONFIG}" is not an environment name — use "${PROD_ENV}"; its stored token decides which Doppler config is read.`,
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
  const { [PROD_OBSERVABILITY_CONFIG]: retired, ...current } = envs

  return retired === undefined ? envs : { [PROD_ENV]: retired, ...current }
}
