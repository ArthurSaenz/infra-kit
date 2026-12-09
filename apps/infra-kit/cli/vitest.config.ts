import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

import packageJson from './package.json' with { type: 'json' }

const EXCLUDE = ['**/node_modules/**', '**/dist/**']

// Files that start real process groups (`ik-hook subagent-qa`, a detached `pnpm run qa`, stage timeouts
// that SIGKILL a tool tree), run the real formatter/linter/tsc toolchain, or race real lock stealers
// against the lock's wall-clock deadlines (lock.test.ts). Run beside other files,
// their deadlines and reaping assertions race the machine's load, so they get their own project:
// one file at a time, after every other file has finished.
const SERIAL = [
  'src/lib/claude-hooks/__tests__/lock.test.ts',
  'src/lib/claude-hooks/lanes/subagent-qa/__tests__/subagent-qa.test.ts',
  'src/lib/claude-hooks/lanes/edit-check/__tests__/run-stage.test.ts',
  'src/lib/claude-hooks/lanes/edit-check/__tests__/edit-check.integration.test.ts',
  'bin/__tests__/ik-heavy-release.test.ts',
]

export default defineConfig(() => {
  return {
    plugins: [],
    // The same constant scripts/build.js defines for the bundle (src/build-defines.d.ts).
    define: { __INFRA_KIT_VERSION__: JSON.stringify(packageJson.version) },
    resolve: {
      alias: {
        '#root': resolve(import.meta.dirname, './src'),
        src: resolve(import.meta.dirname, './src'),
      },
    },
    test: {
      exclude: EXCLUDE,
      environment: 'node',
      // Many files spawn real processes (git, node, a fake gh). Under full-suite load one spawn takes
      // seconds, so vitest's 5 s default failed a different passing test on each run. The timeout only
      // has to catch a hang; no test here asserts speed.
      testTimeout: 30_000,
      // PINNED, not incidental. `forks` is vitest's default today, and it is what puts tests on the
      // MAIN THREAD's `process.stdin` — the only stream carrying node's bootstrap `'pause'` listener
      // (internal/bootstrap/switches/is_main_thread.js:263), which is the mechanism
      // src/tui/__tests__/stdin-pause-semantics.test.ts asserts. Under `threads` that listener count
      // is ZERO and those assertions would pass vacuously. That file guards the guard, so a switch
      // here fails loudly rather than silently hollowing the fence out.
      pool: 'forks',
      setupFiles: ['./vitest.setup.ts'],
      server: {
        deps: {
          // ink-testing-library imports `ink` without declaring it as a dep, so
          // pnpm's strict isolation hides it. Inlining lets vite resolve `ink`
          // from this package's node_modules.
          inline: ['ink-testing-library'],
        },
      },
      // Two projects, disjoint by `exclude`/`include`, so every file still runs exactly once.
      projects: [
        { extends: true, test: { name: 'default', exclude: [...EXCLUDE, ...SERIAL], sequence: { groupOrder: 0 } } },
        {
          extends: true,
          test: { name: 'serial', include: SERIAL, fileParallelism: false, sequence: { groupOrder: 1 } },
        },
      ],
    },
  }
})
