import * as esbuild from 'esbuild'
import fs from 'node:fs'
import path from 'node:path'

const PKG_DIR = path.resolve(import.meta.dirname, '..')
const SRC_DIR = path.join(PKG_DIR, 'src')
const OUT_DIR = path.join(PKG_DIR, 'dist')

// Node refuses to strip types under node_modules (ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING), so
// everything Node itself runs ships compiled: the bin, the Vite config factory the bin's shim loads,
// and the fumadocs-mdx config. Each is bundled with its relative imports; packages stay external.
const NODE_ENTRIES = ['engine/cli.ts', 'engine/vite-config.ts', 'source.config.ts']

// Vite transforms the app sources (routes, components, styles) itself, so they ship as written.
// Skipped: Node-only modules (already inlined into the bundles above), tests, and the route tree
// that only serves this package's own tsc (callers generate theirs into `.tanstack`).
const SKIP = new Set(['__tests__', 'engine', 'source.config.ts', 'docs-aggregation.ts', 'routeTree.gen.ts'])

await esbuild.build({
  entryPoints: NODE_ENTRIES.map((entry) => {
    return path.join(SRC_DIR, entry)
  }),
  outbase: SRC_DIR,
  outdir: OUT_DIR,
  bundle: true,
  packages: 'external',
  platform: 'node',
  format: 'esm',
  target: 'node24',
})

fs.cpSync(SRC_DIR, OUT_DIR, {
  recursive: true,
  filter: (source) => {
    return !SKIP.has(path.basename(source)) && !source.endsWith('.d.ts')
  },
})

for (const entry of NODE_ENTRIES) {
  const out = path.join(OUT_DIR, entry.replace(/\.ts$/, '.js'))

  console.log('✅ Bundled:', path.relative(PKG_DIR, out), '-', +(fs.statSync(out).size / 1024).toPrecision(3), 'KB')
}
