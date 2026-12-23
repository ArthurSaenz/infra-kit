import { describe, expect, it } from 'vitest'

import { code, expectClean, lintCase, lintCaseFixed, only } from './_lint-case.js'

const RULE = 'style/padding-line-between-statements'

describe('padding around multi-line expressions', () => {
  it('requires a blank line before a multi-line call', async () => {
    const messages = await lintCase({
      source: code`
        export const f = async (save: () => Promise<void>, show: (options: object) => void) => {
          await save()
          show({
            severity: 'success',
          })
        }
      `,
      fileName: 'src/x.ts',
    })

    expect(only(messages, RULE).map((m) => m.line)).toEqual([3])
  })

  it('requires a blank line after a multi-line call', async () => {
    const messages = await lintCase({
      source: code`
        export const f = (show: (options: object) => void, close: () => void) => {
          show({
            severity: 'success',
          })
          close()
        }
      `,
      fileName: 'src/x.ts',
    })

    expect(only(messages, RULE).map((m) => m.line)).toEqual([5])
  })

  it('keeps consecutive single-line calls together', async () => {
    const messages = await lintCase({
      source: code`
        export const f = async (start: () => void, save: () => Promise<void>) => {
          start()
          await save()
        }
      `,
      fileName: 'src/x.ts',
    })

    expectClean(messages, RULE)
  })

  it('allows a multi-line call that is alone in its block', async () => {
    const messages = await lintCase({
      source: code`
        export const f = (show: (options: object) => void) => {
          show({
            severity: 'success',
          })
        }
      `,
      fileName: 'src/x.ts',
    })

    expectClean(messages, RULE)
  })

  it('accepts the leading semicolon prettier puts before a parenthesised call', async () => {
    const messages = await lintCase({
      source: code`
        export const f = (row: unknown, ready: boolean) => {
          if (ready) {
            ;(row as Record<string, object>)['a'] = {
              severity: 'success',
            }
          }
        }
      `,
      fileName: 'src/x.ts',
    })

    expectClean(messages, RULE)
  })

  it('autofixes by inserting the blank line', async () => {
    const fixed = await lintCaseFixed({
      source: code`
        export const f = async (save: () => Promise<void>, show: (options: object) => void) => {
          await save()
          show({
            severity: 'success',
          })
        }
      `,
      fileName: 'src/x.ts',
    })

    expect(fixed).toContain('await save()\n\n  show({')
  })
})
