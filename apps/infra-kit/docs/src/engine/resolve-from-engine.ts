import path from 'node:path'
import type { Plugin } from 'vite'

/**
 * Resolve bare imports in repo source files as if the engine imported them.
 *
 * Content pages (`apps/x/docs/a.mdx` compiles to `react/jsx-runtime` and `fumadocs-core/server`
 * imports) and the generated `<caller>/.source/*.ts` (`fumadocs-mdx/runtime/*`) import packages
 * only the engine depends on. Under pnpm's strict layout they resolve from neither file's dir.
 * Files under `node_modules` keep normal resolution, and a miss falls through to it too.
 *
 * @example
 *     resolveFromEngine({ repoRoot, engineEntry: path.join(engineDir, 'src/router.tsx') })
 */
export const resolveFromEngine = (params: { repoRoot: string; engineEntry: string }): Plugin => {
  const { repoRoot, engineEntry } = params
  const repoPrefix = `${repoRoot}${path.sep}`

  return {
    name: 'docs-engine:resolve-from-engine',
    enforce: 'pre',
    async resolveId(id, importer, options) {
      // Relative, absolute, virtual (`\0`), subpath-import (`#`) and protocol ids are not packages.
      if (importer === undefined || /^[./\0#]/.test(id) || id.includes(':')) return null

      const importerPath = importer.split('?')[0]

      if (!importerPath.startsWith(repoPrefix) || importerPath.includes(`${path.sep}node_modules${path.sep}`)) {
        return null
      }

      return this.resolve(id, engineEntry, { ...options, skipSelf: true })
    },
  }
}
