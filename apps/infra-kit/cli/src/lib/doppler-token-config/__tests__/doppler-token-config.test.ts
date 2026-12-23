import { describe, expect, it } from 'vitest'

import { assertCurrentEnvName, foldRetiredProdName, readTokenConfig, resolveDopplerConfig } from '../index'

describe('readTokenConfig', () => {
  it('reads the config a service token names', () => {
    expect(readTokenConfig('dp.st.prod_observability.SECRET')).toBe('prod_observability')
    expect(readTokenConfig('dp.st.dev.SECRET')).toBe('dev')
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
    ['prod', 'dp.st.prod_observability.x', 'prod_observability'],
    ['prod', 'dp.st.prod.x', 'prod'],
    ['prod', 'dp.st.dev.x', 'prod'],
    ['prod', 'dp.st.x', 'prod'],
    ['dev', 'dp.st.prod_observability.x', 'dev'],
  ])('%s with %s asks for %s', (env, token, expected) => {
    expect(resolveDopplerConfig(env, token)).toBe(expected)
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
