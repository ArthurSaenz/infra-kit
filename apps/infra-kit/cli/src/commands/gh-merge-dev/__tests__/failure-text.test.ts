import { describe, expect, it } from 'vitest'

import { REASON_CAP, failureText, outputTail } from '../failure-text'

describe('failureText', () => {
  it('prefers stderr, then stdout', () => {
    expect(failureText({ stderr: 'bad ref\n', stdout: 'out', message: 'm' })).toBe('bad ref')
    expect(failureText({ stderr: ' \n', stdout: 'out\n', message: 'm' })).toBe('out')
  })

  it('takes only the first line of the message, never a stack', () => {
    expect(failureText(new Error('exit code: 1\n    at planOne (file:///cli/dist/cli.js:1:1)'))).toBe('exit code: 1')
  })

  it('keeps the end of a long output and drops colour codes', () => {
    const text = failureText({ stderr: `${'x'.repeat(REASON_CAP)}\n\u001B[31mthe cause\u001B[39m\n` })

    expect(text).toHaveLength(REASON_CAP)
    expect(text.endsWith('\nthe cause')).toBe(true)
  })
})

describe('outputTail', () => {
  it('is empty for a command that printed nothing', () => {
    expect(outputTail(undefined)).toBe('')
  })
})
