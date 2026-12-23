import { existsSync } from 'node:fs'
import { glob, readFile, stat } from 'node:fs/promises'
import path from 'node:path'

import { makeDeriveTitle, makePathToSlugs, toPosix } from './slugs.ts'

/**
 * @fileoverview In-place documentation aggregation for a monorepo (RELOCATION-SAFE).
 *
 * Docs are read where they live (no copying). This module is the single source of truth
 * shared by:
 *  - src/source.config.ts     (fumadocs-mdx: which files to parse + per-file title default)
 *  - src/lib/source.ts        (fumadocs loader: file path -> grouped slug — via the pure slugs module)
 *  - src/engine/vite-config.ts (prerender: enumerate every doc URL up front)
 *
 * The repo root is found by walking up from the CALLER package (the one running `docs-engine`)
 * to `pnpm-workspace.yaml`, never from the engine: installed from npm, the engine sits in the
 * pnpm store, which has no workspace above it. The caller also sets the content root.
 *
 * NOTE: This module uses `node:fs` and must stay OUT of the client bundle. Import it only from
 * build-time / server config (src/source.config.ts, src/engine). Route modules use the pure
 * `./slugs` helpers instead.
 */

const WORKSPACE_MARKER = 'pnpm-workspace.yaml'

/**
 * Walk up from `startDir` until a directory containing `pnpm-workspace.yaml` is found.
 *
 * @example
 *     const root = resolveRepoRoot(import.meta.dirname)
 */
export const resolveRepoRoot = (startDir: string): string => {
  let dir = path.resolve(startDir)

  for (;;) {
    if (existsSync(path.join(dir, WORKSPACE_MARKER))) return dir

    const parent = path.dirname(dir)

    if (parent === dir) {
      throw new Error(
        `[@slip-stream-kit/docs] Could not find ${WORKSPACE_MARKER} walking up from ${startDir}. ` +
          'docs-engine must run from a package inside a pnpm workspace.',
      )
    }

    dir = parent
  }
}

interface DocsAggregation {
  repoRoot: string
  appContentRel: string
  includeGlobs: string[]
  metaGlobs: string[]
  ignoreGlobs: string[]
  pathToSlugs: (filePath: string) => string[]
  deriveTitle: (filePath: string) => string
  getAllDocRelPaths: () => Promise<string[]>
  readDocSlugOverride: (absPath: string) => Promise<string[] | null>
  getAllDocUrls: () => Promise<string[]>
}

// Defensive ignores (node_modules etc. are normally not traversed under pnpm symlinks).
const IGNORE_GLOBS = [
  '!**/node_modules/**',
  '!**/dist/**',
  '!**/build/**',
  '!**/.turbo/**',
  '!**/.source/**',
  '!**/.output/**',
  '!**/.nitro/**',
  '!**/.tanstack/**',
  '!**/coverage/**',
  '!**/ios/**',
  '!**/android/**',
]

const IGNORE_RE =
  /(?:^|\/)(?:node_modules|dist|build|\.turbo|\.source|\.output|\.nitro|\.tanstack|coverage|ios|android|Pods)(?:\/|$)/

// Every top-level name in `dir` except `name`, as plain globs: a name differs from `name` at its
// first differing character, or is a strict prefix of it, or is longer. `[^x]`, not `[!x]`:
// picomatch reads a leading `[!x]` as the characters `!` and `x`.
const allNamesExcept = (dir: string, name: string): string[] => {
  const chars = [...name]

  return [
    ...chars.map((char, index) => {
      return `${dir}/${name.slice(0, index)}[^${char}]*`
    }),
    ...chars.slice(1).map((_char, index) => {
      return `${dir}/${name.slice(0, index + 1)}`
    }),
    `${dir}/${name}?*`,
  ]
}

/**
 * Negations that close every path in the caller dir except the content root, so a `docs/` dir in
 * the caller's notes (which `packages/*`/**`/docs` matches) is never collected. fumadocs hands the
 * `files` lists to Vite's `import.meta.glob` (tinyglobby with `extglob: false`) and to picomatch
 * (dev watcher), so `!(content)` is not an option; the names other than each content path segment
 * are spelled out instead. A plain `!<caller>/*` would make tinyglobby prune the content dir too.
 *
 * @example
 *     callerGuardGlobs('packages/docs', 'packages/docs/content')
 *     // => ['!packages/docs/*.{md,mdx,json,yaml}', '!packages/docs/[^c]*' + '/**', …]
 */
export const callerGuardGlobs = (callerRel: string, contentRel: string): string[] => {
  if (callerRel === '') return []

  const contentInCaller = path.posix.relative(callerRel, contentRel)

  // The content root lies elsewhere, so nothing in the caller dir is a page.
  if (contentInCaller === '' || contentInCaller === '..' || contentInCaller.startsWith('../')) {
    return [`!${callerRel}/**`]
  }

  const globs: string[] = []
  let dir = callerRel

  for (const segment of contentInCaller.split('/')) {
    // Bracket and glob characters would change what the generated patterns match; a leading dot
    // hides the dir from the convention globs altogether.
    if (!/^[\w-][\w.-]*$/.test(segment)) {
      throw new Error(
        `[@slip-stream-kit/docs] --content path segment "${segment}" must use only letters, digits, "-", "_" and "."`,
      )
    }

    globs.push(
      `!${dir}/*.{md,mdx,json,yaml}`,
      ...allNamesExcept(dir, segment).map((glob) => {
        return `!${glob}/**`
      }),
    )

    dir = `${dir}/${segment}`
  }

  return globs
}

/**
 * Build the aggregation API bound to the caller package.
 *
 * @param params.callerDir the package running `docs-engine` (its cwd). The repo root is found by
 * walking up from here to `pnpm-workspace.yaml`.
 * @param params.contentRel the repo-root-relative dir holding the caller's own pages (landing page
 * etc.); they map straight under `/docs`.
 * @example
 *     const agg = createDocsAggregation({ callerDir: process.cwd(), contentRel: 'packages/docs/content' })
 */
export const createDocsAggregation = (params: { callerDir: string; contentRel: string }): DocsAggregation => {
  const { callerDir, contentRel } = params

  const repoRoot = resolveRepoRoot(callerDir)
  const appContentRel = toPosix(contentRel)
  const callerRel = toPosix(path.relative(repoRoot, callerDir))

  /**
   * Convention-based include set (relative to repoRoot):
   *  - any `docs/` directory inside an app or package
   *  - the caller's content root
   *
   * Both convention globs require a `docs/` directory BELOW the package dir (`<kind>/*` then
   * `**`/docs). With `packages/**`/docs, `**` matches zero segments, so a package named `docs`
   * would match at its own root and publish its README, CLAUDE.md and package.json as pages.
   *
   * DEPLOY NOTE: these globs are resolved against `repoRoot` (the workspace root) at BUILD time,
   * i.e. the docs site's content lives across the WHOLE monorepo, not inside the caller. This is
   * incompatible with `turbo prune` — pruning keeps only the caller's dependency graph and drops
   * every `apps/<app>/docs` and `packages/<pkg>/docs` tree, so a pruned build produces an empty
   * docs site. The docs deploy MUST build from the full checkout, not a prune.
   */
  const includeGlobs = [
    'apps/*/**/docs/**/*.{md,mdx}',
    'packages/*/**/docs/**/*.{md,mdx}',
    `${appContentRel}/**/*.{md,mdx}`,
  ]

  /**
   * Meta files (meta.json / *.yaml) drive optional sidebar ordering. `defineDocs` would
   * otherwise scan EVERY json/yaml under `dir` (the repo root), so this scopes the meta
   * collection to the same doc directories.
   */
  const metaGlobs = [
    'apps/*/**/docs/**/*.{json,yaml}',
    'packages/*/**/docs/**/*.{json,yaml}',
    `${appContentRel}/**/*.{json,yaml}`,
  ]

  const ignoreGlobs = [...IGNORE_GLOBS, ...callerGuardGlobs(callerRel, appContentRel)]

  const pathToSlugs = makePathToSlugs({ appContentRel })
  const deriveTitle = makeDeriveTitle({ appContentRel })

  // The prerender list applies the caller guard as a predicate: node's fs.glob does not take
  // extglob negations.
  const liesOutsideCallerContent = (rel: string): boolean => {
    return callerRel !== '' && rel.startsWith(`${callerRel}/`) && !rel.startsWith(`${appContentRel}/`)
  }

  const matchesIgnoredDocPath = (rel: string): boolean => {
    return IGNORE_RE.test(rel) || liesOutsideCallerContent(rel)
  }

  /**
   * All doc files that match the convention, relative to the repo root (sorted, ignores filtered).
   *
   * @example
   *     const rels = await getAllDocRelPaths()
   */
  const getAllDocRelPaths = async (): Promise<string[]> => {
    const out: string[] = []

    for await (const entry of glob(includeGlobs, { cwd: repoRoot })) {
      const rel = toPosix(entry)

      // fs.glob also yields directories (`notes.md/`); fumadocs-mdx globs files only, and the
      // glob descends into the directory on its own. `stat` follows symlinks, as fumadocs does;
      // a dangling one is not a doc, and must not abort the build.
      if (matchesIgnoredDocPath(rel)) continue

      try {
        if ((await stat(path.join(repoRoot, entry))).isFile()) out.push(rel)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }

    return [...new Set(out)].sort()
  }

  /**
   * Read a top-level frontmatter `slug:` override from a doc file, mirroring fumadocs'
   * `slugsFromData('slug')` (string split on '/'). Returns null when there is no frontmatter
   * block or no `slug` key, so the caller falls back to pathToSlugs.
   *
   * @example
   *     const override = await readDocSlugOverride('/repo/apps/ai/docs/guide.md')
   */
  const readDocSlugOverride = async (absPath: string): Promise<string[] | null> => {
    let raw: string

    try {
      raw = (await readFile(absPath, 'utf8')).replace(/\r\n/g, '\n')
    } catch (error) {
      // Only a vanished file falls back to the path slug; an unreadable one would otherwise be
      // prerendered at a URL its frontmatter does not ask for.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null

      throw error
    }

    const block = raw.match(/^---\n([\s\S]*?)\n---/)

    if (!block) return null

    // Capture the whole value and trim in JS — keeping `[ \t]*` and `.*` separate would let
    // them exchange characters (ReDoS lint).
    const slugLine = block[1].match(/^slug:(.*)$/m)

    if (!slugLine) return null

    const value = slugLine[1].trim().replace(/^["']|["']$/g, '')

    return value.split('/').filter((s) => {
      return s.length > 0
    })
  }

  /**
   * Every doc URL (`/docs/...`) for prerender seeding. Throws when two docs resolve to the same
   * URL — one would silently shadow the other.
   *
   * @example
   *     const urls = await getAllDocUrls()
   */
  const getAllDocUrls = async (): Promise<string[]> => {
    const rels = await getAllDocRelPaths()

    const urls = await Promise.all(
      rels.map(async (rel) => {
        const override = await readDocSlugOverride(path.join(repoRoot, rel))
        const slugs = override ?? pathToSlugs(rel)

        return slugs.length === 0 ? '/docs' : `/docs/${slugs.join('/')}`
      }),
    )

    const owners = new Map<string, string>()
    const collisions: string[] = []

    for (const [index, url] of urls.entries()) {
      const owner = owners.get(url)

      if (owner === undefined) owners.set(url, rels[index])
      else collisions.push(`${url} is claimed by both ${owner} and ${rels[index]}`)
    }

    if (collisions.length > 0) {
      throw new Error(`[@slip-stream-kit/docs] Two docs resolve to the same URL:\n  - ${collisions.join('\n  - ')}`)
    }

    return urls.sort()
  }

  return {
    repoRoot,
    appContentRel,
    includeGlobs,
    metaGlobs,
    ignoreGlobs,
    pathToSlugs,
    deriveTitle,
    getAllDocRelPaths,
    readDocSlugOverride,
    getAllDocUrls,
  }
}
