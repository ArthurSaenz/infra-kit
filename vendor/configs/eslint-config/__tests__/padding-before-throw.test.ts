import { describe, expect, it } from 'vitest'

import { code, expectClean, lintCase, lintCaseFixed, only } from './_lint-case.js'

const RULE = 'style/padding-line-between-statements'

describe('padding before throw', () => {
  it('requires a blank line when a throw follows another statement', async () => {
    const messages = await lintCase({
      source: code`
        export const f = (log: (message: string) => void) => {
          log('failed')
          throw new Error('failed')
        }
      `,
      fileName: 'src/x.ts',
    })

    expect(only(messages, RULE).map((m) => m.line)).toEqual([3])
  })

  it('requires it for a rethrow too', async () => {
    const messages = await lintCase({
      source: code`
        export const f = (run: () => void, log: (error: unknown) => void) => {
          try {
            run()
          } catch (error) {
            log(error)
            throw error
          }
        }
      `,
      fileName: 'src/x.ts',
    })

    expect(only(messages, RULE).map((m) => m.line)).toEqual([6])
  })

  it('requires it after a declaration, where the const entries also match', async () => {
    const messages = await lintCase({
      source: code`
        export const f = (read: () => string) => {
          const reason = read()
          throw new Error(reason)
        }
      `,
      fileName: 'src/x.ts',
    })

    expect(only(messages, RULE).map((m) => m.line)).toEqual([3])
  })

  it('allows a throw that opens its block', async () => {
    const messages = await lintCase({
      source: code`
        export const f = (value: string | undefined) => {
          if (!value) {
            throw new Error('missing value')
          }

          return value
        }
      `,
      fileName: 'src/x.ts',
    })

    expectClean(messages, RULE)
  })

  it('autofixes by inserting the blank line', async () => {
    const fixed = await lintCaseFixed({
      source: code`
        export const f = (log: (message: string) => void) => {
          log('failed')
          throw new Error('failed')
        }
      `,
      fileName: 'src/x.ts',
    })

    expect(fixed).toContain("log('failed')\n\n  throw new Error('failed')")
  })
})
