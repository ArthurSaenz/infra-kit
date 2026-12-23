import { describe, expect, it } from 'vitest'

import { OperationError } from 'src/lib/errors/operation-error'

import { buildFeatureBranchName, slug } from '../feature-branch-name'

describe('buildFeatureBranchName', () => {
  it("keeps an upper-case ticket key: 'ABC-123 checkout v2' → feature/ABC-123-checkout-v2", () => {
    expect(buildFeatureBranchName({ name: 'ABC-123 checkout v2' })).toBe('feature/ABC-123-checkout-v2')
  })

  it("does not read a lower-case word-number as a key: 'checkout-2 fix' → feature/checkout-2-fix", () => {
    expect(buildFeatureBranchName({ name: 'checkout-2 fix' })).toBe('feature/checkout-2-fix')
  })

  it('upper-cases --ticket abc-1', () => {
    expect(buildFeatureBranchName({ name: 'checkout v2', ticket: 'abc-1' })).toBe('feature/ABC-1-checkout-v2')
  })

  it('ticket only → feature/<KEY>', () => {
    expect(buildFeatureBranchName({ ticket: 'abc-1' })).toBe('feature/ABC-1')
    expect(buildFeatureBranchName({ name: 'ABC-1' })).toBe('feature/ABC-1')
  })

  it('name only → feature/<slug>', () => {
    expect(buildFeatureBranchName({ name: 'Checkout V2' })).toBe('feature/checkout-v2')
  })

  it('refuses an empty slug with no ticket', () => {
    expect(() => {
      return buildFeatureBranchName({ name: 'Привіт' })
    }).toThrow(OperationError)

    expect(() => {
      return buildFeatureBranchName({ name: 'Привіт' })
    }).toThrow(/no Latin letters or digits/)
  })

  it('refuses a --ticket that is not a ticket key', () => {
    expect(() => {
      return buildFeatureBranchName({ name: 'x', ticket: 'not a key' })
    }).toThrow(/is not a ticket key/)
  })

  it('keeps a ticket when the rest slugs to nothing', () => {
    expect(buildFeatureBranchName({ name: 'Привіт', ticket: 'abc-1' })).toBe('feature/ABC-1')
  })
})

describe('slug', () => {
  it("slug flattens '/' to '-'", () => {
    expect(slug('a/b/c')).toBe('a-b-c')
  })

  it('slug strips diacritics (Café → cafe)', () => {
    expect(slug('Café')).toBe('cafe')
  })

  it('slug drops non-Latin letters', () => {
    expect(slug('fix Привіт bug')).toBe('fix-bug')
  })

  it('collapses repeated dashes and trims dashes and dots', () => {
    expect(slug('  --.a  !!  b.-- ')).toBe('a-b')
  })

  it("collapses '..', which git refuses in a ref name", () => {
    expect(slug('a..b...c')).toBe('a.b.c')
  })

  it("strips a trailing '.lock', which git refuses in a ref name", () => {
    expect(slug('db.lock')).toBe('db')
    expect(slug('db.lock.lock')).toBe('db')
    expect(slug('db.locker')).toBe('db.locker')
  })

  it('caps the slug at 60 chars', () => {
    const capped = slug(`${'a'.repeat(59)}-bcdef`)

    expect(capped).toHaveLength(59)
    expect(slug('x'.repeat(100))).toHaveLength(60)
  })
})
