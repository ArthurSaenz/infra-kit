import { WEB_FUNCTION_SOURCE_ENTRY } from '@slip-stream-kit/config/package-type'
import fs from 'node:fs/promises'
import path from 'node:path'

/** What the code zip holds: the bundle, its source map (for `--enable-source-maps`), and the module marker. */
export const WEB_FUNCTION_BUNDLE_FILES = ['index.js', 'index.js.map', 'package.json'] as const

export interface BundleWebFunctionInput {
  appDir: string
  /** Replaces `__BUILD_ID__`; `/__health` reports it so the deploy can tell the new revision answers. */
  buildId: string
  outDir: string
}

/**
 * Bundles `src/controllers_server/server.ts` into one ESM `index.js` for node24, with the options of the
 * hand-written `bundle-web.mjs` it replaces.
 *
 * @example
 * await bundleWebFunction({ appDir: '/repo/apps/web/api', buildId: 'abcdef123456', outDir: '/tmp/x' })
 * // => /tmp/x/index.js, /tmp/x/index.js.map, /tmp/x/package.json
 */
export const bundleWebFunction = async ({ appDir, buildId, outDir }: BundleWebFunctionInput): Promise<void> => {
  const entry = path.join(appDir, ...WEB_FUNCTION_SOURCE_ENTRY.split('/'))

  await fs.mkdir(outDir, { recursive: true })

  try {
    // Loaded on use: esbuild's native binary is needed by this one step only, never at CLI start.
    const { build } = await import('esbuild')

    await build({
      entryPoints: [entry],
      outfile: path.join(outDir, 'index.js'),
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node24',
      sourcemap: true,
      legalComments: 'none',
      define: { __BUILD_ID__: JSON.stringify(buildId) },
      // CommonJS dependencies (fastify) call require(), which an ESM bundle does not have until it is created.
      banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
    })
  } catch (error) {
    // A missing optional `@esbuild/<platform>` package surfaces here; esbuild's message names it.
    throw new Error(`Bundle ${entry} failed: ${(error as Error).message}`)
  }

  await fs.writeFile(path.join(outDir, 'package.json'), `${JSON.stringify({ type: 'module' })}\n`)
}
