import { describe, expect, it } from 'vitest'

import { OperationError } from 'src/lib/errors/operation-error'

import { compareShadow, renderShadowReport, shadowMaskLines } from '../compare-shadow'

const expected = { project: 'hulyo', config: 'arthur' }
const identity = { DOPPLER_PROJECT: 'hulyo', DOPPLER_CONFIG: 'arthur', DOPPLER_ENVIRONMENT: 'arthur' }

const rowsOf = (comparison: ReturnType<typeof compareShadow>) => {
  if (comparison.status !== 'compared') throw new Error('expected a comparison')

  return Object.fromEntries(
    comparison.rows.map((row) => {
      return [row.key, row]
    }),
  )
}

describe('compareShadow', () => {
  it('gives one row per watched key, with each status', () => {
    const comparison = compareShadow({
      doppler: {
        ...identity,
        AWS_ACCESS_KEY_ID: 'key-a',
        AWS_SECRET_ACCESS_KEY: 'doppler-secret',
        SLACK_TOKEN: 'only-in-doppler',
      },
      legacy: {
        AWS_ACCESS_KEY_ID: 'key-a',
        AWS_SECRET_ACCESS_KEY: 'legacy-secret',
        AWS_REGION: 'eu-west-1',
        SLACK_TOKEN: '',
      },
      expected,
    })

    const rows = rowsOf(comparison)

    expect(Object.keys(rows)).toEqual([
      'AWS_ACCESS_KEY_ID',
      'AWS_SECRET_ACCESS_KEY',
      'AWS_REGION',
      'SERVERLESS_ACCESS_KEY',
      'SLACK_TOKEN',
      'SLACK_CHANNEL',
    ])

    expect(rows.AWS_ACCESS_KEY_ID).toEqual({
      key: 'AWS_ACCESS_KEY_ID',
      status: 'same',
      source: 'both',
      winner: 'github-secrets',
    })

    expect(rows.AWS_SECRET_ACCESS_KEY).toEqual({
      key: 'AWS_SECRET_ACCESS_KEY',
      status: 'different',
      source: 'both',
      winner: 'github-secrets',
    })

    expect(rows.AWS_REGION).toEqual({
      key: 'AWS_REGION',
      status: 'doppler-missing',
      source: 'github-secrets',
      winner: 'github-secrets',
    })

    expect(rows.SLACK_TOKEN).toEqual({
      key: 'SLACK_TOKEN',
      status: 'legacy-missing',
      source: 'doppler',
      winner: 'doppler',
    })
  })

  it('notes a difference that is whitespace only', () => {
    const rows = rowsOf(
      compareShadow({
        doppler: { ...identity, AWS_REGION: 'eu-west-1\n' },
        legacy: { AWS_REGION: 'eu-west-1' },
        expected,
      }),
    )

    expect(rows.AWS_REGION).toEqual({
      key: 'AWS_REGION',
      status: 'different',
      source: 'both',
      winner: 'github-secrets',
      note: 'whitespace only',
    })
  })

  it('reports a key empty on both sides as doppler-missing with a note', () => {
    const rows = rowsOf(compareShadow({ doppler: { ...identity, SLACK_CHANNEL: '' }, legacy: {}, expected }))

    expect(rows.SLACK_CHANNEL).toEqual({
      key: 'SLACK_CHANNEL',
      status: 'doppler-missing',
      source: 'none',
      winner: 'none',
      note: 'legacy empty too',
    })
  })

  it('watches the extra-env keys beside the fixed ones', () => {
    const rows = rowsOf(
      compareShadow({
        doppler: { ...identity, MONITORING_IP: 'monitoring-host' },
        legacy: { MONITORING_IP: 'monitoring-host', TOKEN_FLUX_DB: 'flux' },
        extraKeys: ['MONITORING_IP', 'TOKEN_FLUX_DB'],
        expected,
      }),
    )

    expect(rows.MONITORING_IP?.status).toBe('same')
    expect(rows.TOKEN_FLUX_DB?.status).toBe('doppler-missing')
  })

  it('names GitHub Secrets the winner of an extra-env key whose empty secret overrides Doppler', () => {
    const rows = rowsOf(
      compareShadow({
        doppler: { ...identity, MONITORING_IP: 'monitoring-host' },
        legacy: { MONITORING_IP: '' },
        extraKeys: ['MONITORING_IP', 'TOKEN_FLUX_DB'],
        expected,
      }),
    )

    expect(rows.MONITORING_IP).toEqual({
      key: 'MONITORING_IP',
      status: 'legacy-missing',
      source: 'doppler',
      winner: 'github-secrets',
      note: 'the empty secret overrides Doppler',
    })

    expect(rows.TOKEN_FLUX_DB?.winner).toBe('none')
  })

  it('lists unwatched names without the meta keys, and VITE names apart', () => {
    const comparison = compareShadow({
      doppler: { ...identity, JIRA_TOKEN: 'j', VITE_API_URL: 'v', AWS_REGION: 'r', MONGO_URI: 'm' },
      legacy: {},
      expected,
    })

    expect(comparison).toMatchObject({ unwatched: ['JIRA_TOKEN', 'MONGO_URI'], vite: ['VITE_API_URL'] })
  })

  it('does not compare a config other than the expected one', () => {
    const comparison = compareShadow({
      doppler: { DOPPLER_PROJECT: 'hulyo', DOPPLER_CONFIG: 'dev', AWS_REGION: 'eu-west-1' },
      legacy: { AWS_REGION: 'eu-west-1' },
      expected,
    })

    expect(comparison).toEqual({
      status: 'config-mismatch',
      expected,
      found: { project: 'hulyo', config: 'dev' },
    })

    expect(renderShadowReport(comparison)).not.toContain('|')
  })

  it('refuses a response without a config identity', () => {
    expect(() => {
      return compareShadow({ doppler: { AWS_REGION: 'eu-west-1' }, legacy: {}, expected })
    }).toThrow(OperationError)

    expect(() => {
      return compareShadow({ doppler: { DOPPLER_PROJECT: 'hulyo', DOPPLER_CONFIG: '' }, legacy: {}, expected })
    }).toThrow(/no config identity/)
  })
})

describe('shadowMaskLines', () => {
  it('masks each non-empty value, and each line of a multi-line one', () => {
    expect(shadowMaskLines({ A: 'one', B: '', C: undefined, D: 'first\nsecond\n' })).toEqual([
      '::add-mask::one',
      '::add-mask::first%0Asecond%0A',
      '::add-mask::first',
      '::add-mask::second',
    ])
  })

  it('escapes percent signs', () => {
    expect(shadowMaskLines({ A: '100%sure' })).toEqual(['::add-mask::100%25sure'])
  })

  it('never masks the config identity', () => {
    expect(shadowMaskLines({ ...identity, A: 'one' })).toEqual(['::add-mask::one'])
  })

  it('leaves a value equal to a shown name unmasked', () => {
    expect(shadowMaskLines({ STAGE: 'arthur', A: 'one' }, ['hulyo', 'arthur'])).toEqual(['::add-mask::one'])
  })
})

describe('renderShadowReport', () => {
  const SECRETS = {
    dopplerKey: 'DOPPLER-VALUE-7f3a',
    legacyKey: 'LEGACY-VALUE-91bc',
    multiline: '-----BEGIN KEY-----\nLINE-TWO-55aa\n-----END KEY-----',
    percent: 'pct%41VALUE-c0de',
    quoted: 'quo"ted-VALUE-beef',
  }

  it('prints key names and statuses, the config identity, and no value', () => {
    const comparison = compareShadow({
      doppler: {
        ...identity,
        AWS_ACCESS_KEY_ID: SECRETS.dopplerKey,
        AWS_SECRET_ACCESS_KEY: SECRETS.multiline,
        SERVERLESS_ACCESS_KEY: SECRETS.percent,
        VITE_SECRET: SECRETS.quoted,
      },
      legacy: {
        AWS_ACCESS_KEY_ID: SECRETS.legacyKey,
        AWS_SECRET_ACCESS_KEY: SECRETS.multiline,
        SLACK_TOKEN: SECRETS.quoted,
      },
      expected,
    })

    const report = renderShadowReport(comparison)

    expect(report).toContain('### Doppler shadow report: hulyo / arthur')
    expect(report).toContain('6 job-level keys compared. SSM parameters and Terraform variables are not covered.')
    expect(report).toContain('| `AWS_ACCESS_KEY_ID` | different | GitHub Secrets, Doppler | GitHub Secrets |  |')
    expect(report).toContain('| `AWS_SECRET_ACCESS_KEY` | same | GitHub Secrets, Doppler | GitHub Secrets |  |')
    expect(report).toContain('| `SERVERLESS_ACCESS_KEY` | legacy-missing | Doppler | Doppler |  |')
    expect(report).toContain('| `AWS_REGION` | doppler-missing | none | none | legacy empty too |')
    expect(report).toContain('`VITE_SECRET`')

    for (const value of Object.values(SECRETS)) {
      for (const fragment of value.split('\n')) expect(report).not.toContain(fragment)
    }
  })

  it('names both configs on a mismatch', () => {
    const report = renderShadowReport({
      status: 'config-mismatch',
      expected,
      found: { project: 'hulyo', config: 'dev' },
    })

    expect(report).toContain('`hulyo / dev`')
    expect(report).toContain('`hulyo / arthur`')
  })
})
