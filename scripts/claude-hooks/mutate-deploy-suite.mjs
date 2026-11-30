#!/usr/bin/env node
// One `bash-deploy.test.ts` run against a copy of the deploy lane, for mutate-deploy.mjs: exit 0 when
// every test passed, 1 otherwise. The suite imports the lane as `../bash-deploy`; a Vite alias points
// that one specifier at the copy, so the suite file and the working tree stay untouched.
//
//   node scripts/claude-hooks/mutate-deploy-suite.mjs <path to a bash-deploy.ts copy>
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'

const CLI_ROOT = resolve(import.meta.dirname, '../../apps/infra-kit/cli')
const SUITE = join(CLI_ROOT, 'src/lib/claude-hooks/lanes/__tests__/bash-deploy.test.ts')
const lanePath = process.argv[2]

if (!lanePath) {
  console.error('usage: mutate-deploy-suite.mjs <bash-deploy.ts copy>')
  process.exit(64)
}

// vitest is a dependency of the CLI package, not of the repo root this script lives in.
const { startVitest } = await import(
  pathToFileURL(createRequire(join(CLI_ROOT, 'package.json')).resolve('vitest/node')).href
)

// `config: false`: the package config's projects and setup are not needed by this one file, and
// skipping them keeps a run near one second.
const vitest = await startVitest(
  'test',
  [SUITE],
  { root: CLI_ROOT, config: false, run: true, watch: false, reporters: ['dot'] },
  { resolve: { alias: [{ find: /^\.\.\/bash-deploy$/, replacement: resolve(lanePath) }] } },
)

const files = vitest.state.getFiles()
const passed =
  files.length === 1 &&
  files.every((file) => {
    return file.result?.state === 'pass'
  })

await vitest.close()
process.exit(passed ? 0 : 1)
