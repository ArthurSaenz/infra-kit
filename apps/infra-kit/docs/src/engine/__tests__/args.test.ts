import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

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

  it('accepts a dir whose name starts with two dots', () => {
    expect(parseEngineArgs(['build', '--content', '..pages', '--out', '.output'], CALLER).contentDir).toBe(
      '/repo/packages/docs/..pages',
    )
  })

  it.each([
    ['equal to', ['build', '--content', 'content', '--out', 'content']],
    ['inside', ['build', '--content', 'content', '--out', 'content/keep']],
    ['around', ['build', '--content', 'site/content', '--out', 'site']],
  ])('refuses an --out %s --content', (_case, argv) => {
    expect(() => {
      return parseEngineArgs(argv, CALLER)
    }).toThrow('must not overlap: the build empties --out')
  })
})

describe('parseEngineArgs on an existing --out', () => {
  let caller: string

  beforeEach(async () => {
    caller = await mkdtemp(path.join(tmpdir(), 'docs-args-'))
    await mkdir(path.join(caller, '.output'))
  })

  afterEach(async () => {
    await rm(caller, { recursive: true, force: true })
  })

  const parse = () => {
    return parseEngineArgs(['build', '--content', 'content', '--out', '.output'], caller)
  }

  it('accepts an empty --out', () => {
    expect(parse().outDir).toBe(path.join(caller, '.output'))
  })

  it('accepts an earlier engine build, which holds nitro.json', async () => {
    await writeFile(path.join(caller, '.output/nitro.json'), '{}', 'utf8')
    await mkdir(path.join(caller, '.output/public'))

    expect(parse().outDir).toBe(path.join(caller, '.output'))
  })

  it('refuses a non-empty --out with no nitro.json', async () => {
    await writeFile(path.join(caller, '.output/keep.md'), '# keep\n', 'utf8')

    expect(parse).toThrow('holds files that are not an earlier docs-engine build')
  })
})
