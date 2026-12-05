import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import picomatch from 'picomatch'
import { glob } from 'tinyglobby'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { callerGuardGlobs, createDocsAggregation } from '../docs-aggregation.ts'

// The options Vite's `import.meta.glob` passes to tinyglobby (vite/dist/node/chunks/node.js,
// transformGlobImport): with `extglob: false`, a `!(content)` negation would match nothing.
const VITE_GLOB_OPTIONS = { expandDirectories: false, extglob: false }

// fumadocs-mdx reads the same `files` list two ways: tinyglobby at codegen, picomatch in the dev
// watcher (`hasFile`). The caller's own README, CLAUDE.md and package files must stay out of both.
const FILES = [
  'packages/docs/README.md',
  'packages/docs/CLAUDE.md',
  'packages/docs/package.json',
  'packages/docs/turbo.json',
  'packages/docs/notes/x.md',
  'packages/docs/notes/docs/y.md',
  'packages/docs/notes/docs/meta.json',
  'packages/docs/content/guide/docs/z.md',
  'packages/docs/content/index.mdx',
  'packages/docs/content/guide/a.md',
  'packages/docs/content/guide/meta.json',
  'packages/docs/.tanstack/tmp/x.md',
  'packages/lib/docs/use-x.md',
  'packages/lib/docs/meta.json',
  'apps/web/ui/docs/b.mdx',
  'apps/web/ui/node_modules/z/docs/c.md',
  'vendor/packages/engine/docs/d.md',
]

const KEPT_DOCS = [
  'apps/web/ui/docs/b.mdx',
  'packages/docs/content/guide/a.md',
  'packages/docs/content/guide/docs/z.md',
  'packages/docs/content/index.mdx',
  'packages/lib/docs/use-x.md',
]

const KEPT_META = ['packages/docs/content/guide/meta.json', 'packages/lib/docs/meta.json']

describe('callerGuardGlobs', () => {
  it('spells out every name but the content segment, without extglobs', () => {
    expect(callerGuardGlobs('packages/docs', 'packages/docs/ab')).toEqual([
      '!packages/docs/*.{md,mdx,json,yaml}',
      '!packages/docs/[^a]*/**',
      '!packages/docs/a[^b]*/**',
      '!packages/docs/a/**',
      '!packages/docs/ab?*/**',
    ])
  })

  it('refuses a content segment with glob characters', () => {
    expect(() => {
      return callerGuardGlobs('packages/docs', 'packages/docs/[x]')
    }).toThrow('--content path segment "[x]"')
  })

  it('keeps a two-level content root and drops its siblings, through tinyglobby and picomatch', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'docs-guard-nested-'))

    const files = [
      'packages/docs/src/pages/a.md',
      'packages/docs/src/notes/docs/b.md',
      'packages/docs/src/docs/c.md',
      'packages/docs/src/pagesx/docs/d.md',
      'packages/docs/s/docs/e.md',
    ]

    for (const rel of files) {
      await mkdir(path.dirname(path.join(root, rel)), { recursive: true })
      await writeFile(path.join(root, rel), '# doc\n', 'utf8')
    }

    const patterns = [
      'packages/*/**/docs/**/*.md',
      'packages/docs/src/pages/**/*.md',
      ...callerGuardGlobs('packages/docs', 'packages/docs/src/pages'),
    ]

    const include = patterns.filter((p) => {
      return !p.startsWith('!')
    })

    const ignore = patterns
      .filter((p) => {
        return p.startsWith('!')
      })
      .map((p) => {
        return p.slice(1)
      })

    const matches = picomatch(include, { ignore })

    expect(await glob(patterns, { cwd: root, ...VITE_GLOB_OPTIONS })).toEqual(['packages/docs/src/pages/a.md'])
    expect(
      files.filter((rel) => {
        return matches(rel)
      }),
    ).toEqual(['packages/docs/src/pages/a.md'])
    await rm(root, { recursive: true, force: true })
  })

  it('closes the whole caller dir when the content root lies outside it', () => {
    expect(callerGuardGlobs('packages/docs', 'other/pages')).toEqual(['!packages/docs/**'])
  })

  it('adds nothing for a caller at the repo root', () => {
    expect(callerGuardGlobs('', 'content')).toEqual([])
  })
})

describe('caller-subtree guard', () => {
  let root: string
  let aggregation: ReturnType<typeof createDocsAggregation>

  beforeAll(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'docs-guard-'))
    await writeFile(path.join(root, 'pnpm-workspace.yaml'), 'packages: []\n', 'utf8')

    for (const rel of FILES) {
      await mkdir(path.dirname(path.join(root, rel)), { recursive: true })
      await writeFile(path.join(root, rel), '# doc\n', 'utf8')
    }

    aggregation = createDocsAggregation({
      callerDir: path.join(root, 'packages/docs'),
      contentRel: 'packages/docs/content',
    })
  })

  afterAll(async () => {
    await rm(root, { recursive: true, force: true })
  })

  const pick = (patterns: string[]) => {
    const include = patterns.filter((p) => {
      return !p.startsWith('!')
    })

    const ignore = patterns
      .filter((p) => {
        return p.startsWith('!')
      })
      .map((p) => {
        return p.slice(1)
      })

    return picomatch(include, { ignore })
  }

  it.each([
    [
      'docs',
      () => {
        return [...aggregation.includeGlobs, ...aggregation.ignoreGlobs]
      },
      KEPT_DOCS,
    ],
    [
      'meta',
      () => {
        return [...aggregation.metaGlobs, ...aggregation.ignoreGlobs]
      },
      KEPT_META,
    ],
  ])('keeps only content and convention %s files through tinyglobby', async (_kind, patterns, kept) => {
    expect((await glob(patterns(), { cwd: root, ...VITE_GLOB_OPTIONS })).sort()).toEqual(kept)
  })

  it.each([
    [
      'docs',
      () => {
        return [...aggregation.includeGlobs, ...aggregation.ignoreGlobs]
      },
      KEPT_DOCS,
    ],
    [
      'meta',
      () => {
        return [...aggregation.metaGlobs, ...aggregation.ignoreGlobs]
      },
      KEPT_META,
    ],
  ])('keeps only content and convention %s files through picomatch', (_kind, patterns, kept) => {
    const matches = pick(patterns())

    expect(
      FILES.filter((rel) => {
        return matches(rel)
      }).sort(),
    ).toEqual(kept)
  })

  it('lists the same docs for prerender', async () => {
    expect(await aggregation.getAllDocRelPaths()).toEqual(KEPT_DOCS)
  })

  it('maps the content root under /docs and resolves the repo root from the caller', async () => {
    expect(aggregation.repoRoot).toBe(root)
    expect(await aggregation.getAllDocUrls()).toEqual([
      '/docs',
      '/docs/guide/a',
      '/docs/guide/docs/z',
      '/docs/lib/use-x',
      '/docs/web-ui/b',
    ])
  })
})
