import path from 'node:path'

import type { PackageCheck } from '../types'

/** Leaf folders whose name is not the role the package name carries. */
const ROLE_BY_LEAF: Readonly<Record<string, string>> = { tests: 'e2e', 'mobile-app': 'mobile' }

/**
 * The name an app package must carry, derived from its path: `apps/<app>/<leaf>` → `<app>-<role>`.
 * A leaf that already starts with the app name is not prefixed again. Null outside `apps/<app>/<leaf>`,
 * so `packages/*` and packages nested deeper keep whatever name they have.
 *
 * @example
 * expectedAppPackageName('/repo', '/repo/apps/client/tests') // => 'client-e2e'
 * @example
 * expectedAppPackageName('/repo', '/repo/apps/seo/seo-destinations') // => 'seo-destinations'
 */
export const expectedAppPackageName = (repoRoot: string, packageDir: string): string | null => {
  const segments = path.relative(repoRoot, packageDir).split(path.sep)
  const [top, app, leaf] = segments

  if (segments.length !== 3 || top !== 'apps' || !app || !leaf) {
    return null
  }

  const role = ROLE_BY_LEAF[leaf] ?? leaf

  return role === app || role.startsWith(`${app}-`) ? role : `${app}-${role}`
}

/**
 * Check that a private package under `apps/` is named after its path, so the name `pnpm --filter`
 * takes is the same in every repo. A published package keeps its registry name.
 */
export const checkPackageName = (
  repoRoot: string,
  packageDir: string,
  pkgJson: { name?: string; private?: boolean },
): PackageCheck[] => {
  const expected = expectedAppPackageName(repoRoot, packageDir)

  if (expected === null || pkgJson.private !== true) {
    return []
  }

  if (pkgJson.name === expected) {
    return [{ name: 'package-name', status: 'pass', message: 'matches the apps/ path' }]
  }

  const relDir = path.relative(repoRoot, packageDir).split(path.sep).join('/')

  return [
    {
      name: 'package-name',
      // `warn` until every consumer repo has renamed; a `fail` would break their audit on upgrade.
      status: 'warn',
      message: `"${pkgJson.name ?? ''}" should be "${expected}" — a package at ${relDir} is named <app>-<role>`,
    },
  ]
}
