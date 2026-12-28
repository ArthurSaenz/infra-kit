import tsParser from '@typescript-eslint/parser'
import { Linter } from 'eslint'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { resetPackageRootCache } from '../../../utils/package-root'
import type { Options } from '../no-import-cycle'
import { noImportCycle } from '../no-import-cycle'

const OPTIONS: Options = { rootAlias: 'src', modules: ['lib', 'integrations'] }

// The graph is read from disk, so every case is a real package in a temp folder.
describe('no-import-cycle', () => {
  let root: string

  const write = (files: Record<string, string>): void => {
    for (const [relPath, code] of Object.entries(files)) {
      const full = path.join(root, 'src', relPath)

      mkdirSync(path.dirname(full), { recursive: true })
      writeFileSync(full, code)
    }
  }

  const lint = (relPath: string, code: string, options: Options = OPTIONS): string[] => {
    const config: Linter.Config = {
      files: ['**/*.{ts,tsx}'],
      plugins: { '@wl': { rules: { 'no-import-cycle': noImportCycle } } },
      languageOptions: { parser: tsParser },
      rules: { '@wl/no-import-cycle': ['error', options] },
    }

    return new Linter({ cwd: root })
      .verify(code, config, { filename: path.join(root, 'src', relPath) })
      .map((message) => {
        return message.message
      })
  }

  const chainOf = (message: string | undefined): string | undefined => {
    return /cycle(?: between modules)?: (.*?)\. Move/.exec(message ?? '')?.[1]
  }

  beforeEach(() => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), 'no-import-cycle-')))
    writeFileSync(path.join(root, 'package.json'), '{ "name": "fixture" }\n')
  })

  afterEach(() => {
    vi.useRealTimers()
    resetPackageRootCache()
    rmSync(root, { recursive: true, force: true })
  })

  it('reports a file cycle through a barrel, with the chain', () => {
    write({
      'lib/a/a.ts': '',
      'lib/b/index.ts': "export { b } from './b'",
      'lib/b/b.ts': "import { a } from 'src/lib/a/a'",
    })

    const messages = lint('lib/a/a.ts', "import { b } from 'src/lib/b'")

    expect(messages).toHaveLength(1)
    expect(chainOf(messages[0])).toBe('lib/a/a.ts → lib/b/index.ts → lib/b/b.ts → lib/a/a.ts')
  })

  it('reports a module cycle that has no file cycle', () => {
    write({
      'lib/a/one.ts': '',
      'lib/a/two.ts': '',
      'integrations/gh/index.ts': "import { two } from 'src/lib/a/two'",
    })

    const messages = lint('lib/a/one.ts', "import { gh } from 'src/integrations/gh'")

    expect(messages).toHaveLength(1)
    expect(chainOf(messages[0])).toBe('lib/a → integrations/gh → lib/a')
  })

  it('reports only file cycles without `modules`', () => {
    write({ 'lib/a/one.ts': '', 'lib/a/two.ts': '', 'lib/b/b.ts': "import { two } from 'src/lib/a/two'" })

    expect(lint('lib/a/one.ts', "import { b } from 'src/lib/b/b'", { rootAlias: 'src' })).toEqual([])
  })

  it('reports a file cycle inside one module', () => {
    write({ 'lib/a/one.ts': '', 'lib/a/two.ts': "import { one } from './one.js'" })

    expect(chainOf(lint('lib/a/one.ts', "import { two } from './two.js'")[0])).toBe(
      'lib/a/one.ts → lib/a/two.ts → lib/a/one.ts',
    )
  })

  it('accepts an acyclic diamond', () => {
    write({
      'lib/a/a.ts': '',
      'lib/b/b.ts': "import { d } from 'src/lib/d/d'",
      'lib/c/c.ts': "import { d } from 'src/lib/d/d'",
      'lib/d/d.ts': '',
    })

    expect(lint('lib/a/a.ts', "import { b } from 'src/lib/b/b'\nimport { c } from 'src/lib/c/c'")).toEqual([])
  })

  it('does not report an import that only leads INTO a cycle', () => {
    write({
      'lib/a/a.ts': '',
      'lib/b/b.ts': "import { c } from 'src/lib/c/c'",
      'lib/c/c.ts': "import { b } from 'src/lib/b/b'",
    })

    expect(lint('lib/a/a.ts', "import { b } from 'src/lib/b/b'")).toEqual([])
  })

  it('counts a dynamic import at any depth, on both sides', () => {
    write({
      'lib/a/a.ts': '',
      'lib/b/b.tsx': "export const load = async () => { return <T>{await import('src/lib/a/a')}</T> }",
    })

    expect(lint('lib/a/a.ts', "const load = () => { return import('src/lib/b/b') }")).toHaveLength(1)
  })

  it.each([
    ['a type-only import', "import type { A } from 'src/lib/a/a'"],
    ['inline type specifiers', "import { type A } from 'src/lib/a/a'"],
    ['a type-level import()', "export type A = typeof import('src/lib/a/a')"],
    ['an import() in a comment', "/** Loads `import('src/lib/a/a')` lazily. */\nexport const b = 1"],
    ['a file that does not parse', "import { a } from 'src/lib/a/a'\nconst = ;"],
  ])('ignores %s on the way back', (_name, code) => {
    write({ 'lib/a/a.ts': '', 'lib/b/b.ts': code })

    expect(lint('lib/a/a.ts', "import { b } from 'src/lib/b/b'")).toEqual([])
  })

  it('ignores a type-only import in the linted file', () => {
    write({ 'lib/a/a.ts': '', 'lib/b/b.ts': "import { a } from 'src/lib/a/a'" })

    expect(lint('lib/a/a.ts', "import type { B } from 'src/lib/b/b'")).toEqual([])
  })

  it('keeps tests out of the graph and does not check them', () => {
    write({
      'lib/a/a.ts': '',
      'lib/b/b.ts': '',
      'lib/b/__tests__/b.test.ts': "import { a } from 'src/lib/a/a'",
      'lib/c/c.ts': "import { t } from 'src/lib/c/__tests__/helper'",
    })

    expect(lint('lib/a/a.ts', "import { b } from 'src/lib/b/b'")).toEqual([])
    expect(lint('lib/c/__tests__/helper.ts', "import { c } from 'src/lib/c/c'")).toEqual([])
  })

  it.each(['..', '../index', 'src'])('sees a cycle through the root barrel imported as %s', (specifier) => {
    write({ 'index.ts': "export { a } from './lib/a'", 'lib/a.ts': '' })

    expect(lint('lib/a.ts', `import { b } from '${specifier}'`)).toHaveLength(1)
  })

  it('resolves a file before a folder index, and a source before its emitted name', () => {
    write({
      'lib/a.ts': '',
      'lib/w.tsx': "import { a } from './a'",
      'lib/w/index.ts': '',
      'lib/x.ts': "import { a } from './a'",
      'lib/x.js': '',
    })

    expect(lint('lib/a.ts', "import { w } from './w'\nimport { x } from './x.js'")).toHaveLength(2)
  })

  it('survives a dangling symlink and a very large generated file', () => {
    write({
      'lib/a.ts': '',
      'lib/b.ts': "import { a } from './a'",
      'lib/generated.ts': Array.from({ length: 150_000 }, (_, index) => {
        return `type T${index} = 1`
      }).join('\n'),
    })

    symlinkSync('nowhere', path.join(root, 'src/lib/.#a.ts'))

    expect(lint('lib/a.ts', "import { b } from './b'")).toHaveLength(1)
  }, 30_000)

  it('honours `ignore`', () => {
    write({ 'lib/a/a.ts': '', 'lib/b/b.ts': "import { a } from 'src/lib/a/a'" })

    expect(lint('lib/a/a.ts', "import { b } from 'src/lib/b/b'", { ...OPTIONS, ignore: ['**/lib/a/**'] })).toEqual([])
  })

  it('sees an edit made while the process lives, as in an editor', () => {
    write({ 'lib/a/a.ts': '', 'lib/b/b.ts': "import { a } from 'src/lib/a/a'" })
    vi.useFakeTimers({ toFake: ['Date'] })

    expect(lint('lib/a/a.ts', "import { b } from 'src/lib/b/b'")).toHaveLength(1)

    write({ 'lib/b/b.ts': 'export const b = 1' })
    vi.setSystemTime(Date.now() + 10_000)

    expect(lint('lib/a/a.ts', "import { b } from 'src/lib/b/b'")).toEqual([])
  })
})
