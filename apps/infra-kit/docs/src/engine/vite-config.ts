import tailwindcss from '@tailwindcss/vite'
import { tanstackStart } from '@tanstack/react-start/plugin/vite'
import react from '@vitejs/plugin-react'
import mdx from 'fumadocs-mdx/vite'
import { nitro } from 'nitro/vite'
import { readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import process from 'node:process'
import type { UserConfig } from 'vite'

import { createDocsAggregation } from '../lib/docs-aggregation.ts'
import { ENGINE_CLIENT_DEPS } from './client-deps.ts'
import { resolveFromEngine } from './resolve-from-engine.ts'

const requireEnv = (name: string): string => {
  const value = process.env[name]

  if (value === undefined) throw new Error(`[@slip-stream-kit/docs] ${name} is unset; run the site through docs-engine`)

  return value
}

/**
 * The docs site's Vite config, with the caller package as root. Every generated file
 * (`.source`, `.tanstack`, `.nitro`, `node_modules/.vite`, the output dir) lands in the caller;
 * the engine dir is only read. Caller data comes from the `DOCS_ENGINE_*` env `cli.ts` sets,
 * because Vite loads this through a config file (see `cli.ts`).
 *
 * @example
 *     export default () => createDocsViteConfig()
 */
export const createDocsViteConfig = async (): Promise<UserConfig> => {
  const callerDir = requireEnv('DOCS_ENGINE_CALLER_DIR')
  const outDir = requireEnv('DOCS_ENGINE_OUT_DIR')
  const port = Number(requireEnv('DOCS_ENGINE_PORT'))

  const { repoRoot, appContentRel, getAllDocUrls } = createDocsAggregation({
    callerDir,
    contentRel: requireEnv('DOCS_ENGINE_CONTENT_REL'),
  })

  const engineDir = realpathSync(path.resolve(import.meta.dirname, '../..'))
  // `src` in the repo, `dist` once packed: the build lays dist out like src (app sources copied,
  // node-run files compiled), so both resolve from this file's own location and extension.
  const appDir = realpathSync(path.resolve(import.meta.dirname, '..'))
  const sourceConfig = path.join(appDir, `source.config${path.extname(import.meta.filename)}`)
  const engineName = (JSON.parse(readFileSync(path.join(engineDir, 'package.json'), 'utf8')) as { name: string }).name
  const engineRequire = createRequire(import.meta.url)
  const tslibEs6 = engineRequire.resolve('tslib/tslib.es6.js')

  // With pnpm `enableGlobalVirtualStore`, deps resolve to the global store OUTSIDE the repo.
  // TanStack Start's SSR dev runner serves nitro/react-start entries via /@fs/, which Vite
  // blocks unless the store root is on server.fs.allow. Derive it from a real dep's path.
  const nitroReal = realpathSync(path.dirname(engineRequire.resolve('nitro/package.json')))
  const storeIdx = nitroReal.indexOf(`${path.sep}store${path.sep}`)

  const pnpmStoreRoot =
    storeIdx >= 0 ? nitroReal.slice(0, storeIdx + `${path.sep}store`.length) : path.dirname(nitroReal)

  const tanstackDir = path.join(callerDir, '.tanstack')
  const generatedRouteTree = path.join(tanstackDir, 'route-tree.gen.ts')
  const sourceDir = path.join(callerDir, '.source')

  // Seed every aggregated doc URL so prerendering is deterministic even if a page
  // is not reachable by link crawling.
  const docUrls = await getAllDocUrls()

  const pages = [
    { path: '/' },
    { path: '/docs' },
    ...docUrls.map((url) => {
      return { path: url }
    }),
    // Static Orama search index — emit at the raw path (no /index.html) so the
    // static client can fetch /api/search and parse the JSON.
    { path: '/api/search', prerender: { enabled: true, outputPath: '/api/search' } },
  ]

  return {
    root: callerDir,
    cacheDir: path.join(callerDir, 'node_modules/.vite'),
    // Expose the content-rel to the runtime loader (source.ts) without it importing
    // the node:fs aggregation module.
    define: {
      'import.meta.env.VITE_DOCS_CONTENT_REL': JSON.stringify(appContentRel),
    },
    server: {
      port,
      strictPort: true,
      fs: { allow: [repoRoot, engineDir, pnpmStoreRoot] },
    },
    plugins: [
      resolveFromEngine({ repoRoot, engineEntry: path.join(appDir, 'router.tsx') }),
      mdx(undefined, { configPath: sourceConfig, outDir: sourceDir }),
      tailwindcss(),
      tanstackStart({
        // start-plugin-core joins this onto the root, so it must be root-relative; the router
        // paths below go through path.resolve and may be absolute.
        srcDirectory: path.relative(callerDir, appDir),
        router: {
          routesDirectory: path.join(appDir, 'routes'),
          generatedRouteTree,
          tmpDir: path.join(tanstackDir, 'tmp'),
        },
        // Static-only output: SPA shell + prerendered pages, no running server required.
        spa: { enabled: true },
        prerender: { enabled: true, crawlLinks: true },
        pages,
      }),
      react(),
      // Nitro emits the static client (<out>/public) that is uploaded to S3.
      nitro({ buildDir: path.join(callerDir, '.nitro'), output: { dir: outDir } }),
    ],
    optimizeDeps: {
      include: ENGINE_CLIENT_DEPS.map((id) => {
        return `${engineName} > ${id}`
      }),
    },
    resolve: {
      alias: {
        '@': appDir,
        collections: sourceDir,
        '#docs-route-tree': generatedRouteTree,
        // Force the ESM build of tslib; the CJS default breaks prerender with
        // "Cannot destructure property '__extends'".
        tslib: tslibEs6,
      },
    },
  }
}
