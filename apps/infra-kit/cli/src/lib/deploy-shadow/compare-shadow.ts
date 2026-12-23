import { OperationError } from 'src/lib/errors/operation-error'

/** The job-level keys every shared deploy job consumes; a repo's `extraEnv` keys are added per run. */
export const SHADOW_WATCH_KEYS = [
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_REGION',
  'SERVERLESS_ACCESS_KEY',
  'SLACK_TOKEN',
  'SLACK_CHANNEL',
] as const

/**
 * The keys Doppler adds to every config. Their values name the project and config, so they are shown
 * and never masked: DopplerHQ/secrets-fetch-action skips the same three.
 */
const DOPPLER_META_KEYS: readonly string[] = ['DOPPLER_PROJECT', 'DOPPLER_CONFIG', 'DOPPLER_ENVIRONMENT']

export type ShadowStatus = 'same' | 'different' | 'doppler-missing' | 'legacy-missing'

/** Where a non-empty value exists. */
export type ShadowSource = 'both' | 'github-secrets' | 'doppler' | 'none'

/** Whose value a deploy uses today. */
export type ShadowWinner = Exclude<ShadowSource, 'both'>

export interface ShadowRow {
  key: string
  status: ShadowStatus
  source: ShadowSource
  winner: ShadowWinner
  note?: string
}

export interface ShadowTarget {
  project: string
  config: string
}

export type ShadowComparison =
  | {
      status: 'compared'
      target: ShadowTarget
      rows: ShadowRow[]
      /** Doppler key names outside the watch set, meta keys and `VITE_*` excluded. */
      unwatched: string[]
      /** `VITE_*` key names: a build with `--env-mode=loose` bakes them into the bundle. */
      vite: string[]
    }
  | { status: 'config-mismatch'; expected: ShadowTarget; found: ShadowTarget }

interface CompareShadowInput {
  /** The Doppler config, key to computed value. */
  doppler: Record<string, string>
  /** The values that deploy today, by watched key. Absent and empty mean the same. */
  legacy: Record<string, string | undefined>
  /** The repo's `extraEnv` key names, watched beside {@link SHADOW_WATCH_KEYS}. */
  extraKeys?: string[]
  expected: ShadowTarget
}

const compareKey = (key: string, doppler: string, legacy: string): Omit<ShadowRow, 'source' | 'winner'> => {
  if (doppler === '' && legacy === '') return { key, status: 'doppler-missing', note: 'legacy empty too' }
  if (doppler === '') return { key, status: 'doppler-missing' }
  if (legacy === '') return { key, status: 'legacy-missing' }
  if (doppler === legacy) return { key, status: 'same' }

  return doppler.trim() === legacy.trim()
    ? { key, status: 'different', note: 'whitespace only' }
    : { key, status: 'different' }
}

/**
 * The precedence of the shared deploy job (`secrets.x || env.X` in ik-deploy-service.yml): the GitHub
 * secret first, Doppler when it is empty. `deploy-run` spreads extra-env lines over the environment
 * instead, so there an empty secret still beats the Doppler value.
 */
const shadowRow = (key: string, doppler: string, legacy: string, isExtra: boolean): ShadowRow => {
  const row = compareKey(key, doppler, legacy)

  if (legacy !== '') return { ...row, source: doppler === '' ? 'github-secrets' : 'both', winner: 'github-secrets' }
  if (doppler === '') return { ...row, source: 'none', winner: 'none' }

  return isExtra
    ? { ...row, source: 'doppler', winner: 'github-secrets', note: 'the empty secret overrides Doppler' }
    : { ...row, source: 'doppler', winner: 'doppler' }
}

/**
 * Compare one Doppler config with the values that deploy today, key by key. Returns names and statuses
 * only: no value, hash or length leaves this function.
 *
 * A service token selects its own config, so the config identity comes from the response and a config
 * other than the expected one is reported instead of compared.
 *
 * @example
 * compareShadow({
 *   doppler: { DOPPLER_PROJECT: 'hulyo', DOPPLER_CONFIG: 'arthur', AWS_REGION: 'eu-west-1' },
 *   legacy: { AWS_REGION: 'eu-west-1' },
 *   expected: { project: 'hulyo', config: 'arthur' },
 * }) // rows: AWS_REGION same, the other five doppler-missing
 */
export const compareShadow = (input: CompareShadowInput): ShadowComparison => {
  const { doppler, legacy, expected } = input
  const project = doppler.DOPPLER_PROJECT ?? ''
  const config = doppler.DOPPLER_CONFIG ?? ''

  if (project === '' || config === '') {
    throw new OperationError(undefined, {
      operation: 'deploy-shadow-report',
      remediation: 'check that the token is a Doppler service token for one config',
      stderrExcerpt: 'the Doppler response has no config identity (DOPPLER_PROJECT / DOPPLER_CONFIG)',
    })
  }

  if (project !== expected.project || config !== expected.config) {
    return { status: 'config-mismatch', expected, found: { project, config } }
  }

  const extraKeys = input.extraKeys ?? []
  const watched = [...new Set([...SHADOW_WATCH_KEYS, ...extraKeys])]

  const others = Object.keys(doppler)
    .filter((key) => {
      return !watched.includes(key) && !DOPPLER_META_KEYS.includes(key)
    })
    .sort()

  return {
    status: 'compared',
    target: { project, config },
    rows: watched.map((key) => {
      return shadowRow(key, doppler[key] ?? '', legacy[key] ?? '', extraKeys.includes(key))
    }),
    unwatched: others.filter((key) => {
      return !key.startsWith('VITE_')
    }),
    vite: others.filter((key) => {
      return key.startsWith('VITE_')
    }),
  }
}

/** Encoded as @actions/core's setSecret does: the runner decodes these before registering the mask. */
const maskCommand = (value: string): string => {
  return `::add-mask::${value.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A')}`
}

/**
 * The `::add-mask::` lines for a set of values: each value whole, and each line of a multi-line one,
 * because the runner matches a log line against the masks and a whole multi-line value never equals one.
 * A value equal to one of `shown` (the project and config names the report prints) is left unmasked:
 * a mask on it would turn the report header into `***`.
 *
 * @example
 * shadowMaskLines({ A: 'x', DOPPLER_CONFIG: 'dev' }) // ['::add-mask::x']
 */
export const shadowMaskLines = (values: Record<string, string | undefined>, shown: string[] = []): string[] => {
  const secrets = Object.entries(values).flatMap(([key, value]) => {
    if (DOPPLER_META_KEYS.includes(key) || value === undefined || value === '' || shown.includes(value)) return []

    const lines = value.split(/\r?\n/).filter((line) => {
      return line.trim() !== ''
    })

    return lines.length > 1 ? [value, ...lines] : [value]
  })

  return [...new Set(secrets)].map(maskCommand)
}

const code = (name: string): string => {
  return `\`${name}\``
}

const SOURCE_LABELS: Record<ShadowSource, string> = {
  both: 'GitHub Secrets, Doppler',
  'github-secrets': 'GitHub Secrets',
  doppler: 'Doppler',
  none: 'none',
}

const nameList = (names: string[]): string => {
  return names.length === 0 ? 'none' : names.map(code).join(', ')
}

/**
 * The comparison as Markdown, for the job summary and the log.
 *
 * @example
 * renderShadowReport(comparison) // '### Doppler shadow report: hulyo / arthur\n…'
 */
export const renderShadowReport = (comparison: ShadowComparison): string => {
  if (comparison.status === 'config-mismatch') {
    const found = code(`${comparison.found.project} / ${comparison.found.config}`)
    const expected = code(`${comparison.expected.project} / ${comparison.expected.config}`)

    return [
      '### Doppler shadow report: config-mismatch',
      '',
      `The token reads ${found}; this run expected ${expected}.`,
      'Nothing was compared. Store the service token of the expected config and run again.',
      '',
    ].join('\n')
  }

  const { target, rows, unwatched, vite } = comparison

  return [
    `### Doppler shadow report: ${target.project} / ${target.config}`,
    '',
    `${rows.length} job-level keys compared. SSM parameters and Terraform variables are not covered.`,
    'Source: where a value exists. Winner: whose value a deploy uses today.',
    '',
    '| Key | Status | Source | Winner | Note |',
    '| --- | --- | --- | --- | --- |',
    ...rows.map((row) => {
      return `| ${code(row.key)} | ${row.status} | ${SOURCE_LABELS[row.source]} | ${SOURCE_LABELS[row.winner]} | ${row.note ?? ''} |`
    }),
    '',
    `Doppler keys outside the watch set (${unwatched.length}): ${nameList(unwatched)}`,
    '',
    `VITE keys, baked into builds if this config were injected (${vite.length}): ${nameList(vite)}`,
    '',
  ].join('\n')
}
