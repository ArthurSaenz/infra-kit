import { describe, expect, it } from 'vitest'

import { toFeatureBranch } from '../feature-branch'

describe('toFeatureBranch', () => {
  it('toFeatureBranch keeps case and strips the prefix', () => {
    expect(toFeatureBranch('feature/ABC-1-x')).toBe('feature/ABC-1-x')
    expect(toFeatureBranch('ABC-1-x')).toBe('feature/ABC-1-x')
  })

  it('trims and turns spaces into dashes', () => {
    expect(toFeatureBranch(' Checkout V2 ')).toBe('feature/Checkout-V2')
  })
})
