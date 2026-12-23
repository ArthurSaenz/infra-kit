import { describe, expect, it } from 'vitest'

import {
  assertCurrentEnvName,
  foldRetiredProdName,
  matchesEnvConfig,
  readTokenConfig,
  resolveDopplerConfig,
} from '../index'

describe('readTokenConfig', () => {
  it('reads the config a service token names', () => {
    expect(readTokenConfig('dp.st.observability-prod.SECRET')).toBe('observability-prod')
    expect(readTokenConfig('dp.st.dev_local.SECRET')).toBe('dev_local')
  })

  it.each([['dp.st.SECRET'], ['dp.pt.dev.SECRET'], ['SECRET'], [''], ['dp.st.dev.SECRET.extra']])(
    'returns null for %j, so no secret part can be printed as a config',
    (token) => {
      expect(readTokenConfig(token)).toBeNull()
    },
  )
})

describe('resolveDopplerConfig', () => {
  it.each([
    ['dev', 'dp.st.dev.x', 'dev'],
    ['dev', 'dp.st.dev_local.x', 'dev_local'],
    ['prod', 'dp.st.observability-prod.x', 'observability-prod'],
    ['prod', 'dp.st.x', 'prod'],
  ])('%s with %s asks for %s', (env, token, expected) => {
    expect(resolveDopplerConfig(env, token)).toBe(expected)
  })
})

describe('matchesEnvConfig', () => {
  it.each([
    ['its own config', 'dev', 'dev', undefined, [], true],
    ['a branch of it', 'dev', 'dev_local', 'dev', [], true],
    ['a listed independent config', 'prod', 'observability-prod', 'observability-prod', ['observability-prod'], true],
    ['an unlisted independent config', 'prod', 'observability-prod', 'observability-prod', [], false],
    ['another environment', 'dev', 'prod', 'prod', [], false],
    ['a branch of another environment', 'dev', 'prod_ro', 'prod', [], false],
    ['a look-alike name Doppler does not confirm', 'dev', 'dev_local', undefined, [], false],
  ])('%s', (_, env, config, dopplerEnvironment, independentConfigs, expected) => {
    expect(matchesEnvConfig({ env, config, dopplerEnvironment, independentConfigs })).toBe(expected)
  })
})

describe('the retired environment name', () => {
  it('is refused with the name to use instead', () => {
    expect(() => {
      return assertCurrentEnvName('prod_observability')
    }).toThrow(/use "prod"/)

    expect(() => {
      return assertCurrentEnvName('prod')
    }).not.toThrow()
  })

  it('folds into prod, and an existing prod token wins', () => {
    expect(foldRetiredProdName({ dev: 'd', prod_observability: 'o' })).toEqual({ dev: 'd', prod: 'o' })
    expect(foldRetiredProdName({ prod: 'p', prod_observability: 'o' })).toEqual({ prod: 'p' })
  })
})
