import { describe, expect, it } from 'vitest'

import { USAGE, parseEngineArgs } from '../args.ts'

const CALLER = '/repo/packages/docs'

describe('parseEngineArgs', () => {
  it('resolves content and out against the caller, with the default port', () => {
    expect(parseEngineArgs(['build', '--content', 'content', '--out', '.output'], CALLER)).toEqual({
      mode: 'build',
      contentDir: '/repo/packages/docs/content',
      outDir: '/repo/packages/docs/.output',
      port: 3030,
    })
  })

  it('reads --port for dev', () => {
    expect(parseEngineArgs(['dev', '--content', 'content', '--out', '.output', '--port', '4100'], CALLER).port).toBe(
      4100,
    )
  })

  it.each([
    [[]],
    [['preview', '--content', 'content', '--out', '.output']],
    [['build', '--out', '.output']],
    [['build', '--content', 'content']],
    [['build', 'extra', '--content', 'content', '--out', '.output']],
  ])('refuses %j with the usage line', (argv) => {
    expect(() => {
      return parseEngineArgs(argv, CALLER)
    }).toThrow(USAGE)
  })

  it('refuses an unknown flag', () => {
    expect(() => {
      return parseEngineArgs(['build', '--content', 'content', '--out', '.output', '--root', '/'], CALLER)
    }).toThrow(/--root/)
  })

  it.each([['0'], ['70000'], ['abc']])('refuses port %s', (port) => {
    expect(() => {
      return parseEngineArgs(['dev', '--content', 'content', '--out', '.output', '--port', port], CALLER)
    }).toThrow('--port must be a TCP port')
  })

  it.each([
    ['--out', ['build', '--content', 'content', '--out', '../../vendor/x']],
    ['--out', ['build', '--content', 'content', '--out', '.']],
    ['--content', ['build', '--content', '/elsewhere', '--out', '.output']],
  ])('refuses a %s outside the caller', (flag, argv) => {
    expect(() => {
      return parseEngineArgs(argv, CALLER)
    }).toThrow(`${flag} must be a directory inside ${CALLER}`)
  })
})
