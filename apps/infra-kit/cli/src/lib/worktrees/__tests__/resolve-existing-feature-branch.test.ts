import { describe, expect, it } from 'vitest'

import { findCaseCollision, resolveExistingFeatureBranch } from '../feature-branch-refs'

describe('resolveExistingFeatureBranch', () => {
  it('matches case-insensitively', () => {
    expect(resolveExistingFeatureBranch('Checkout V2', ['feature/checkout-v2', 'feature/other'])).toBe(
      'feature/checkout-v2',
    )

    expect(resolveExistingFeatureBranch('abc-1-x', ['feature/ABC-1-x'])).toBe('feature/ABC-1-x')
    expect(resolveExistingFeatureBranch('feature/ABC-1-x', ['feature/ABC-1-x'])).toBe('feature/ABC-1-x')
  })

  it('returns undefined when nothing matches', () => {
    expect(resolveExistingFeatureBranch('nope', ['feature/checkout-v2'])).toBeUndefined()
  })

  it('refuses an ambiguous case-insensitive match, naming both', () => {
    expect(() => {
      return resolveExistingFeatureBranch('abc-1', ['feature/ABC-1', 'feature/abc-1'])
    }).toThrow(/feature\/ABC-1 and feature\/abc-1/)
  })
})

describe('findCaseCollision', () => {
  it('findCaseCollision names the local and origin ref that differ only in case', () => {
    expect(
      findCaseCollision('feature/abc-12-case', [
        'feature/ABC-12-case',
        'origin/feature/Abc-12-Case',
        'feature/abc-12-case',
        'feature/other',
      ]),
    ).toEqual(['feature/ABC-12-case', 'origin/feature/Abc-12-Case'])
  })

  it('finds nothing when every ref is either identical or a different name', () => {
    expect(findCaseCollision('feature/x', ['feature/x', 'origin/feature/x', 'feature/y'])).toEqual([])
  })
})
