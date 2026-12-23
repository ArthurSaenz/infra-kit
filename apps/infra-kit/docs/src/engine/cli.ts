#!/usr/bin/env node
import { copyFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { createBuilder, createServer } from 'vite'

import { resolveRepoRoot } from '../lib/docs-aggregation.ts'
import { parseEngineArgs } from './args.ts'
import { checkPeers } from './preflight.ts'

const callerDir = process.cwd()

/**
 * Write the Vite config file the caller's run loads. An inline config (`configFile: false`) is
 * not enough: TanStack Start prerenders through `vite.preview({ configFile })`, which re-reads
 * only the file and would start with no plugins. It lives in the caller, so Vite's bundled
 * config temp file lands in the caller's `node_modules`, never in the engine. The factory keeps
 * this file's extension, so the shim follows the engine into a compiled `dist/`.
 */
const writeConfigShim = async (): Promise<string> => {
  const shimDir = path.join(callerDir, '.tanstack')
  const shim = path.join(shimDir, 'docs-engine.vite.config.mjs')
  const factoryUrl = pathToFileURL(path.join(import.meta.dirname, `vite-config${path.extname(import.meta.filename)}`))

  await mkdir(shimDir, { recursive: true })

  await writeFile(
    shim,
    `import { createDocsViteConfig } from ${JSON.stringify(factoryUrl.href)}\nexport default () => createDocsViteConfig()\n`,
  )

  return shim
}

const main = async (): Promise<void> => {
  const { mode, contentDir, outDir, port } = parseEngineArgs(process.argv.slice(2), callerDir)

  const enginePackage = JSON.parse(await readFile(path.join(import.meta.dirname, '../../package.json'), 'utf8')) as {
    peerDependencies: Record<string, string>
  }

  const problems = checkPeers(callerDir, enginePackage.peerDependencies)

  if (problems.length > 0) throw new Error(`engine peers are not ready in the caller:\n  - ${problems.join('\n  - ')}`)

  // A typo in --content would otherwise build a site without the caller's pages, and no error.
  const contentStat = await stat(contentDir).catch(() => {
    return undefined
  })

  if (!contentStat?.isDirectory()) throw new Error(`--content ${contentDir} is not a directory`)

  const repoRoot = resolveRepoRoot(callerDir)

  process.env.DOCS_ENGINE_CALLER_DIR = callerDir
  process.env.DOCS_ENGINE_CONTENT_REL = path.relative(repoRoot, contentDir).split(path.sep).join('/')
  process.env.DOCS_ENGINE_OUT_DIR = outDir
  process.env.DOCS_ENGINE_PORT = String(port)

  const configFile = await writeConfigShim()

  if (mode === 'dev') {
    const server = await createServer({ configFile, root: callerDir })

    await server.listen()
    server.printUrls()

    return
  }

  const builder = await createBuilder({ configFile, root: callerDir })

  await builder.buildApp()

  // S3 serves index.html for `/` and as the error document; without it every route 404s.
  const publicDir = path.join(outDir, 'public')

  await copyFile(path.join(publicDir, '_shell.html'), path.join(publicDir, 'index.html')).catch((error: unknown) => {
    throw new Error(`the build wrote no ${path.join(publicDir, '_shell.html')}`, { cause: error })
  })
}

try {
  await main()
} catch (error) {
  console.error(`[docs-engine] ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
}
