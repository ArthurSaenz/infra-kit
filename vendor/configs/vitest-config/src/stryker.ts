import type { PartialStrykerOptions } from '@stryker-mutator/api/core'
import { fileURLToPath } from 'node:url'

/**
 * Shared Stryker configuration. Each package's `stryker.config.mjs` calls this with its own
 * `import.meta.dirname`. Stryker resolves every path below from the package cwd, so `dirname` is
 * unused today; it keeps the call shape of `defineNodeConfig`.
 * The README has the override merge rules.
 */
export const defineStrykerConfig = (_dirname: string, overrides: PartialStrykerOptions = {}): PartialStrykerOptions => {
  const defaults = {
    testRunner: 'vitest',
    // No `configFile`: an absolute path would make Vitest load the original package instead of
    // the sandbox copy, and every mutant would survive or pass untested.
    vitest: { pool: 'threads' },
    // Resolved at call time: the runner sits in this package's node_modules, which a consumer
    // cannot reach by name under pnpm.
    plugins: [fileURLToPath(import.meta.resolve('@stryker-mutator/vitest-runner'))],
    mutate: ['src/**/*.{ts,tsx}', '!src/**/__tests__/**', '!src/**/*.test.{ts,tsx}'],
    reporters: ['clear-text', 'progress', 'html'],
    htmlReporter: { fileName: '.stryker/report.html' },
    incremental: true,
    incrementalFile: '.stryker/incremental.json',
    tempDirName: '.stryker-tmp',
    // 'always' also removes the sandbox after a failed run, so no stale copy is left for a later
    // `vitest run` to pick up. Debug a failed run with `--cleanTempDir false`.
    cleanTempDir: 'always',
    thresholds: { high: 80, low: 60, break: null },
  } satisfies PartialStrykerOptions

  return {
    ...defaults,
    ...overrides,
    vitest: { ...defaults.vitest, ...(overrides.vitest as object | undefined) },
    htmlReporter: { ...defaults.htmlReporter, ...overrides.htmlReporter },
    thresholds: { ...defaults.thresholds, ...overrides.thresholds },
  }
}
