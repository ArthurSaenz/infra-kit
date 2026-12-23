import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { resolveBin } from '../../run-stage'

const CLI_ROOT = resolve(import.meta.dirname, '../../../../../../..')

export type Tool = 'prettier' | 'eslint' | 'tsc'

export interface EditFixture {
  pkgDir: string
  file: string
  cleanup: () => void
}

export interface EditFixtureOptions {
  fileName?: string
  /** Which real tools the package's `node_modules/.bin` forwards to; none by default. */
  tools?: Tool[]
  tsconfig?: boolean
  eslintConfig?: string
  /** Pinned per package, so prettier assertions do not rest on the defaults. */
  prettierConfig?: string
}

/**
 * A throwaway package OUTSIDE the repo and outside any `node_modules` (prettier skips files under
 * one). Its `.bin` entries `exec` this package's real tools: a copied pnpm shim would resolve its
 * target relative to the copy, and a symlink relative to the link.
 */
export const makeEditFixture = (source: string, options: EditFixtureOptions = {}): EditFixture => {
  // realpath: on macOS the tmpdir is a `/var` → `/private/var` symlink, and tools report real paths.
  const pkgDir = realpathSync(mkdtempSync(join(tmpdir(), 'ik-edit-check-')))
  const binDir = join(pkgDir, 'node_modules', '.bin')
  const fileName = options.fileName ?? 'src.ts'

  mkdirSync(binDir, { recursive: true })
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: 'tmp-edit-check', version: '0.0.0' }))

  for (const tool of options.tools ?? []) {
    // The same walk the stage uses: prettier and eslint are installed at the workspace root, tsc here.
    const real = resolveBin(CLI_ROOT, tool)

    if (!real) throw new Error(`fixture: no ${tool} installed at or above ${CLI_ROOT}`)

    writeFileSync(join(binDir, tool), `#!/bin/sh\nexec "${real}" "$@"\n`, {
      mode: 0o755,
    })
  }

  if (options.tsconfig) {
    writeFileSync(
      join(pkgDir, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { strict: true, noEmit: true, skipLibCheck: true } }),
    )
  }
  if (options.eslintConfig) writeFileSync(join(pkgDir, 'eslint.config.mjs'), options.eslintConfig)
  if (options.prettierConfig) writeFileSync(join(pkgDir, '.prettierrc'), options.prettierConfig)
  writeFileSync(join(pkgDir, fileName), source)

  return {
    pkgDir,
    file: join(pkgDir, fileName),
    cleanup: () => {
      rmSync(pkgDir, { recursive: true, force: true })
    },
  }
}
