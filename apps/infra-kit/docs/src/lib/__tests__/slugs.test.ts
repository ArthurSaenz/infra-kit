import { describe, expect, it } from 'vitest'

import { makePathToSlugs } from '../slugs.ts'

// The caller's content root maps to clean URLs (and its index to the landing).
const pathToSlugs = makePathToSlugs({ appContentRel: 'packages/docs/content' })

describe('makePathToSlugs', () => {
  it('groups app docs by package and drops scaffolding segments', () => {
    expect(pathToSlugs('apps/ai/agent/docs/draft.md')).toEqual(['ai-agent', 'draft'])
    expect(pathToSlugs('packages/lib-fe-hooks/docs/use-x.md')).toEqual(['lib-fe-hooks', 'use-x'])
    expect(pathToSlugs('packages/lib-be-api/src/api/auth.md')).toEqual(['lib-be-api-api', 'auth'])
  })

  it('maps the content root and folder index/readme to landings', () => {
    expect(pathToSlugs('packages/docs/content/index.mdx')).toEqual([])
    expect(pathToSlugs('packages/lib-fe-hooks/docs/readme.md')).toEqual(['lib-fe-hooks'])
  })

  it('maps nested content under /docs', () => {
    expect(pathToSlugs('packages/docs/content/guides/intro.mdx')).toEqual(['guides', 'intro'])
  })

  it('keeps a content-root index below the root at its /index URL', () => {
    expect(pathToSlugs('packages/docs/content/docs-ui/index.mdx')).toEqual(['docs-ui', 'index'])
  })

  it('matches the content root as a path PREFIX, not a substring', () => {
    // A package that happens to contain the same relative dir must NOT be mistaken for the landing.
    expect(pathToSlugs('packages/foo/packages/docs/content/x.md')).toEqual(['foo', 'content', 'x'])
  })
})
