import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ServerlessFunction, ServerlessManifest } from 'src/dev/serverless-manifest'

import { findMissingEnv, resolveTimeoutMs } from '../invoke'

const fn = (overrides: Partial<ServerlessFunction> = {}): ServerlessFunction => {
  return { name: 'job', handler: 'dist/job.run', events: [], timeout: undefined, environment: {}, ...overrides }
}

const manifest = (overrides: Partial<ServerlessManifest> = {}): ServerlessManifest => {
  return { timeout: undefined, environment: {}, functions: [], ...overrides }
}

beforeEach(() => {
  vi.stubEnv('DEV_SERVER_TIMEOUT_MS', undefined)
})

afterEach(() => {
  vi.unstubAllEnvs()
})

/* eslint-disable no-template-curly-in-string -- serverless.yml variables, as written */
describe('findMissingEnv', () => {
  it('names only what the deploy resolves from outside and the env lacks', () => {
    const environment = {
      SSM: '${ssm:/a}',
      SSM_REGION: '${ssm(eu-west-1):/a}',
      CF: '${cf:stack.out}',
      FROM_ENV: '${env:X}',
      PARAM: '${param:x}',
      REF: { Ref: 'Bucket' },
      LOADED: '${ssm:/b}',
      LITERAL: 'on',
      NUMBER: 1,
      EMPTY: null,
      STAGE: '${sls:stage}',
      SELF: '${self:custom.x}',
    }

    expect(findMissingEnv(manifest({ environment }), fn(), { LOADED: 'secret' })).toEqual([
      'SSM',
      'SSM_REGION',
      'CF',
      'FROM_ENV',
      'PARAM',
      'REF',
    ])
  })

  it('lets a function value replace the provider value', () => {
    const target = fn({ environment: { A: 'literal', B: '${ssm:/b}' } })

    expect(findMissingEnv(manifest({ environment: { A: '${ssm:/a}' } }), target, {})).toEqual(['B'])
  })
})

describe('resolveTimeoutMs', () => {
  it('takes the function, then the provider, then 6 s', () => {
    expect(resolveTimeoutMs(manifest({ timeout: 20 }), fn({ timeout: 120 }))).toBe(120_000)
    expect(resolveTimeoutMs(manifest({ timeout: 20 }), fn())).toBe(20_000)
    expect(resolveTimeoutMs(manifest(), fn())).toBe(6000)
  })

  it('skips a value that is not a number', () => {
    expect(resolveTimeoutMs(manifest({ timeout: 20 }), fn({ timeout: '${self:custom.t}' }))).toBe(20_000)
  })

  it('lets DEV_SERVER_TIMEOUT_MS win', () => {
    vi.stubEnv('DEV_SERVER_TIMEOUT_MS', '50')

    expect(resolveTimeoutMs(manifest(), fn({ timeout: 120 }))).toBe(50)
  })

  it('ignores an override of 0 and stays within what setTimeout takes', () => {
    vi.stubEnv('DEV_SERVER_TIMEOUT_MS', '0')
    expect(resolveTimeoutMs(manifest(), fn({ timeout: 120 }))).toBe(120_000)

    vi.stubEnv('DEV_SERVER_TIMEOUT_MS', '99999999999')
    expect(resolveTimeoutMs(manifest(), fn())).toBe(2 ** 31 - 1)
  })
})
