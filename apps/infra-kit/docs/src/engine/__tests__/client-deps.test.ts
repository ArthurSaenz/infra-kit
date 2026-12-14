import { glob, readFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

import { ENGINE_CLIENT_DEPS } from '../client-deps.ts'

const SRC = path.resolve(import.meta.dirname, '../..')

// Prebundled by TanStack Start itself (its `optimizeDeps.include` / `resolve.dedupe`).
const PEERS = new Set(['react', 'react-dom', '@tanstack/react-router', '@tanstack/react-start'])

// Imported by modules the client never runs: the search index route, and the fumadocs loader
// that only server functions call.
const SERVER_ONLY = new Set([
  'fumadocs-core/search/server',
  'fumadocs-core/source',
  'fumadocs-core/source/lucide-icons',
  'fumadocs-core/source/plugins/slugs',
])

// Imported by generated files in the caller, not by `src`.
const GENERATED_ONLY = new Set(['fumadocs-mdx/runtime/browser'])

const matchesBareSpecifier = (id: string): boolean => {
  return !/^(?:[./#]|@\/|collections\/|node:)/.test(id)
}

// Group 2 is everything between the keyword and the specifier, to tell `import type` /
// `export type` apart and to require `from` on an export (`export const x = 'y'` is no import).
const STATIC_RE = /^(import|export)([^'";]*)'([^']+)'/gm
const DYNAMIC_RE = /\bimport\(\s*'([^']+)'/g

const bareImportsOf = (text: string): string[] => {
  const ids: string[] = []

  for (const [, keyword, clause, id] of text.matchAll(STATIC_RE)) {
    const isType = /^\s+type\s/.test(clause)
    const isReexport = keyword === 'export' && /\sfrom\s*$/.test(clause)

    if (!isType && (keyword === 'import' || isReexport)) ids.push(id)
  }

  for (const [, id] of text.matchAll(DYNAMIC_RE)) ids.push(id)

  return ids.filter(matchesBareSpecifier)
}

const scanBareImports = async (): Promise<Set<string>> => {
  const ids = new Set<string>()

  for await (const rel of glob('**/*.{ts,tsx}', {
    cwd: SRC,
    exclude: (name) => {
      // `source.config.ts` and `engine/` run in Node, not in the client.
      return name === '__tests__' || name === 'engine' || name === 'source.config.ts' || name === 'routeTree.gen.ts'
    },
  })) {
    const text = await readFile(path.join(SRC, rel), 'utf8')

    for (const id of bareImportsOf(text)) ids.add(id)
  }

  return ids
}

describe('the import scanner', () => {
  it('reads static imports, re-exports and dynamic imports, and skips types and string literals', () => {
    const text = [
      "import { a } from 'pkg-a'",
      "import type { B } from 'pkg-b'",
      "export { c } from 'pkg-c'",
      "export type { D } from 'pkg-d'",
      "export const e = 'not-a-package'",
      "const f = await import('pkg-f')",
      "import g from './local'",
    ].join('\n')

    expect(bareImportsOf(text)).toEqual(['pkg-a', 'pkg-c', 'pkg-f'])
  })
})

describe('engine client deps', () => {
  it('lists every client-side bare import of the engine, and nothing else', async () => {
    const scanned = [...(await scanBareImports())].filter((id) => {
      return !PEERS.has(id) && !SERVER_ONLY.has(id)
    })

    expect([...ENGINE_CLIENT_DEPS].sort()).toEqual([...scanned, ...GENERATED_ONLY].sort())
  })

  it('keeps every server-only exclusion backed by a real import', async () => {
    const scanned = await scanBareImports()

    expect(
      [...SERVER_ONLY].filter((id) => {
        return !scanned.has(id)
      }),
    ).toEqual([])
  })
})
