import fs from 'node:fs/promises'
import process from 'node:process'
import { z } from 'zod'

import {
  SHADOW_WATCH_KEYS,
  compareShadow,
  fetchDopplerConfig,
  renderShadowReport,
  shadowMaskLines,
} from 'src/lib/deploy-shadow'
import { OperationError } from 'src/lib/errors/operation-error'
import { jsonOutput } from 'src/lib/json-output'
import { textContent } from 'src/types'

interface DeployShadowReportOptions {
  /** The Doppler project the token is expected to read. */
  project: string
  /** The Doppler config the token is expected to read: the environment's name. */
  config: string
  env?: Record<string, string | undefined>
  apiBase?: string
  timeoutMs?: number
  log?: (line: string) => void
}

/** `deploy-shadow-report --json`. Names and statuses only. */
export const deployShadowReportOutputSchema = {
  status: z.enum(['compared', 'config-mismatch']),
  ok: z.boolean(),
  project: z.string(),
  config: z.string(),
  rows: z.array(
    z.object({
      key: z.string(),
      status: z.enum(['same', 'different', 'doppler-missing', 'legacy-missing']),
      note: z.string().optional(),
    }),
  ),
  unwatched: z.array(z.string()),
  vite: z.array(z.string()),
}

const result = (structuredContent: z.infer<z.ZodObject<typeof deployShadowReportOutputSchema>>) => {
  return { content: textContent(JSON.stringify(structuredContent, null, 2)), structuredContent }
}

/** The shared job's `extra-env` format: `KEY=VALUE` lines. A line without a valid key is dropped. */
const extraEnvEntries = (lines: string | undefined): Record<string, string> => {
  return Object.fromEntries(
    (lines ?? '').split('\n').flatMap((line) => {
      const separator = line.indexOf('=')
      const key = line.slice(0, Math.max(separator, 0))

      return /^[A-Z_][A-Z0-9_]*$/.test(key) ? [[key, line.slice(separator + 1)]] : []
    }),
  )
}

/**
 * Compare one Doppler config with the GitHub secrets that deploy today and report, per job-level key,
 * whether the two agree. Reads only: nothing is exported, deployed or written but the report.
 *
 * Reads `DOPPLER_TOKEN`, a `LEGACY_<KEY>` per watched key and `INFRA_KIT_EXTRA_ENV` from the
 * environment. Every value is masked before the first report line, and no value is ever printed.
 *
 * @example
 * await deployShadowReport({ project: 'hulyo', config: 'arthur' })
 */
export const deployShadowReport = async (options: DeployShadowReportOptions) => {
  const { project, config, env = process.env } = options

  // Under `--json` stdout holds the JSON document alone, so the masks and the report move to stderr.
  const stream = jsonOutput.enabled ? process.stderr : process.stdout

  const log =
    options.log ??
    ((line: string) => {
      stream.write(`${line}\n`)
    })

  const token = env.DOPPLER_TOKEN ?? ''

  if (token === '') {
    throw new OperationError(undefined, {
      operation: 'deploy-shadow-report',
      remediation: "pass the config's Doppler service token as DOPPLER_TOKEN",
      stderrExcerpt: 'no token: DOPPLER_TOKEN is empty',
    })
  }

  const extra = extraEnvEntries(env.INFRA_KIT_EXTRA_ENV)
  const shown = [project, config]

  // An extra-env line wins over a LEGACY_ value of the same key, as it does in the deploy step's env.
  const legacy = {
    ...Object.fromEntries(
      SHADOW_WATCH_KEYS.map((key) => {
        return [key, env[`LEGACY_${key}`]]
      }),
    ),
    ...extra,
  }

  // Before the fetch: a multi-line GitHub secret is masked by the runner line by line, as `KEY=value`.
  for (const line of shadowMaskLines(legacy, shown)) log(line)

  const doppler = await fetchDopplerConfig({ token, apiBase: options.apiBase, timeoutMs: options.timeoutMs })

  // On a mismatch the report names the config the token really reads, so that name stays readable too.
  const found = [doppler.DOPPLER_PROJECT ?? '', doppler.DOPPLER_CONFIG ?? '']

  for (const line of shadowMaskLines(doppler, [...shown, ...found])) log(line)

  const comparison = compareShadow({
    doppler,
    legacy,
    extraKeys: Object.keys(extra),
    expected: { project, config },
  })

  const report = renderShadowReport(comparison)

  log(report)

  if (env.GITHUB_STEP_SUMMARY !== undefined && env.GITHUB_STEP_SUMMARY !== '') {
    await fs.appendFile(env.GITHUB_STEP_SUMMARY, `${report}\n`)
  }

  if (comparison.status === 'config-mismatch') {
    return result({
      status: 'config-mismatch',
      ok: false,
      project: comparison.found.project,
      config: comparison.found.config,
      rows: [],
      unwatched: [],
      vite: [],
    })
  }

  return result({
    status: 'compared',
    ok: true,
    project: comparison.target.project,
    config: comparison.target.config,
    rows: comparison.rows,
    unwatched: comparison.unwatched,
    vite: comparison.vite,
  })
}
