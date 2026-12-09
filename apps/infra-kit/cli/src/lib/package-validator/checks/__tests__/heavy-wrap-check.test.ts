import { describe, expect, it } from 'vitest'

import { checkHeavyWrap } from '../heavy-wrap-check'

describe('checkHeavyWrap', () => {
  it('fails once per unwrapped heavy task, naming the package, the script, the expected value and the fix', () => {
    const checks = checkHeavyWrap('@ws/lib', {
      test: 'vitest run',
      build: 'rm -rf dist && tsc',
      'ts-check': 'ik-heavy -- tsc --noEmit',
      'eslint-check': 'echo skip',
      'prettier-check': 'prettier --check .',
    })

    expect(checks).toEqual([
      {
        name: 'heavy-wrap:test',
        status: 'fail',
        message:
          '@ws/lib "test" runs outside a heavy slot; expected "ik-heavy -- vitest run" — run: infra-kit audit --fix --all',
      },
      {
        name: 'heavy-wrap:build',
        status: 'fail',
        message: String.raw`@ws/lib "build" runs outside a heavy slot; expected "ik-heavy -- sh -c 'rm -rf dist && tsc \"$@\"' sh" — run: infra-kit audit --fix --all`,
      },
    ])
  })

  it('fails a hand-written ik heavy prefix, which the fix normalises', () => {
    expect(checkHeavyWrap('@ws/lib', { test: 'ik heavy -- vitest run' })).toEqual([
      expect.objectContaining({ name: 'heavy-wrap:test', status: 'fail' }),
    ])
  })

  it('adds no row for a compliant package or one without heavy scripts', () => {
    expect(checkHeavyWrap('@ws/lib', { test: 'ik-heavy -- vitest run', build: 'true' })).toEqual([])
    expect(checkHeavyWrap('@ws/lib', {})).toEqual([])
  })
})
