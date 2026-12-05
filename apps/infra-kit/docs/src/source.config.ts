import { defineConfig, defineDocs, frontmatterSchema } from 'fumadocs-mdx/config'
import process from 'node:process'
import { z } from 'zod'

import { createDocsAggregation } from './lib/docs-aggregation.ts'

const callerDir = process.env.DOCS_ENGINE_CALLER_DIR
const contentRel = process.env.DOCS_ENGINE_CONTENT_REL

if ((callerDir === undefined) !== (contentRel === undefined)) {
  throw new Error(
    '[@slip-stream-kit/docs] DOCS_ENGINE_CALLER_DIR and DOCS_ENGINE_CONTENT_REL are set together, by docs-engine',
  )
}

// Without a caller (the engine's own ts-check runs the fumadocs-mdx bin to get the generated
// types) there is no content root, so the collections stay empty instead of guessing one.
const aggregation =
  callerDir !== undefined && contentRel !== undefined ? createDocsAggregation({ callerDir, contentRel }) : undefined

const dir = aggregation?.repoRoot ?? import.meta.dirname
const ignoreGlobs = aggregation?.ignoreGlobs ?? []

const deriveTitle =
  aggregation?.deriveTitle ??
  (() => {
    return 'Overview'
  })

/**
 * Read docs in-place from across the monorepo (no copying). `dir` is the repo root and
 * `files` selects only the convention-based set. Files without a frontmatter `title`
 * fall back to a path-derived title so every page renders with a heading.
 */
export const docs = defineDocs({
  dir,
  docs: {
    files: aggregation ? [...aggregation.includeGlobs, ...ignoreGlobs] : [],
    postprocess: {
      includeProcessedMarkdown: true,
    },
    schema: (ctx) => {
      return frontmatterSchema.extend({
        title: z.string().default(deriveTitle(ctx.path)),
        // Optional per-file URL override. Read by the loader's `slugs` fn via
        // `slugsFromData('slug')`; pageSchema strips unknown keys, so it must be declared
        // here to survive into `file.data`.
        slug: z.string().optional(),
      })
    },
  },
  meta: {
    // Scope meta scanning to doc dirs only — otherwise it scans every JSON in the repo.
    files: aggregation ? [...aggregation.metaGlobs, ...ignoreGlobs] : [],
  },
})

export default defineConfig()
