import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import picomatch from 'picomatch'
import { glob } from 'tinyglobby'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { createDocsAggregation } from '../docs-aggregation.ts'

// fumadocs-mdx reads the same `files` list two ways: tinyglobby at codegen, picomatch in the dev
// watcher (`hasFile`). The caller's own README, CLAUDE.md and package files must stay out of both.
const FILES = [
  'packages/docs/README.md',
  'packages/docs/CLAUDE.md',
  'packages/docs/package.json',
  'packages/docs/turbo.json',
  'packages/docs/notes/x.md',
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
  'packages/docs/content/index.mdx',
  'packages/lib/docs/use-x.md',
]

const KEPT_META = ['packages/docs/content/guide/meta.json', 'packages/lib/docs/meta.json']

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
    expect((await glob(patterns(), { cwd: root })).sort()).toEqual(kept)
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

  it('drops a docs dir nested in the caller outside its content root from prerender', async () => {
    const nested = 'packages/docs/notes/docs/y.md'

    await mkdir(path.dirname(path.join(root, nested)), { recursive: true })
    await writeFile(path.join(root, nested), '# doc\n', 'utf8')

    expect(await aggregation.getAllDocRelPaths()).not.toContain(nested)
    await rm(path.join(root, 'packages/docs/notes/docs'), { recursive: true })
  })

  it('maps the content root under /docs and resolves the repo root from the caller', async () => {
    expect(aggregation.repoRoot).toBe(root)
    expect(await aggregation.getAllDocUrls()).toEqual(['/docs', '/docs/guide/a', '/docs/lib/use-x', '/docs/web-ui/b'])
  })
})
