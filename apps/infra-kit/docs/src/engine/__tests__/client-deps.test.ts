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

// Group 1 is everything between `import` and the specifier, to tell `import type` apart.
const IMPORT_RE = /^import([^'"]*)'([^']+)'/gm

const isBare = (id: string): boolean => {
  return !/^(?:[./#]|@\/|collections\/|node:)/.test(id)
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

    for (const [, clause, id] of text.matchAll(IMPORT_RE)) {
      if (!/^\s+type\s/.test(clause) && isBare(id)) ids.add(id)
    }
  }

  return ids
}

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
