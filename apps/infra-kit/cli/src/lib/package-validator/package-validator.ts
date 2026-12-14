import path from 'node:path'

import type { AdoptionState } from 'src/lib/agent-guidance/adoption'
import { detectPackageType } from 'src/lib/agent-guidance/package-type'
import { DEFAULT_RULES } from 'src/lib/package-config'
import type { ResolvedPackageRules } from 'src/lib/package-config'

import {
  checkAgentGuidance,
  checkConfig,
  checkE2e,
  checkFiles,
  checkHeavyWrap,
  checkPackageName,
  checkRootConfig,
  checkScripts,
  checkTurbo,
} from './checks'
import { loadAuthoredPackageConfig, matchesVendorPackage, readDeclaredPackageType, readPackageJson } from './loader'
import type { PackageCheck, PackageValidationResult } from './types'

// Re-exported on the historical import path so consumers and tests that reach
// for the loader through `package-validator` keep resolving after the split.
export { discoverPackages, loadPackageConfig } from './loader'
export type { PackageCheck, PackageValidationResult } from './types'

const checkPackageConfig = async (
  packageDir: string,
  baseline: Readonly<ResolvedPackageRules>,
): Promise<{ checks: PackageCheck[]; rules: ResolvedPackageRules | null }> => {
  const { check, rules } = await checkConfig(packageDir, baseline)

  return { checks: [check], rules }
}

/** Caller-supplied context for one {@link validatePackage} run. */
export interface ValidatePackageOptions {
  /**
   * Whether the enclosing workspace has adopted per-package guidance blocks, and the
   * evidence for it. Absent means "not adopted" — the eight existing call sites pass no
   * options, and an un-probed workspace must never enforce.
   */
  adoption?: AdoptionState
  /**
   * Set for the monorepo root. The root `CLAUDE.md` carries the *root* marker pair, so the
   * package-scoped `agent-guidance` check would resolve it to `foreign-block` and fail every
   * consumer's `infra-kit-check-root`. The check is skipped entirely instead.
   */
  isRoot?: boolean
  /**
   * Repo root, so the package type can be inferred from the path (`apps/<app>/tests` → e2e) the
   * same way the guidance writer infers it. Absent, only a declared `type` or a dependency signal counts.
   */
  repoRoot?: string
}

/** What an absent `adoption` option means: never enforce on a workspace nobody probed. */
const UNADOPTED: AdoptionState = { adopted: false, workspaceRoot: null }

const resolvePackageType = async (
  packageDir: string,
  pkgJson: Awaited<ReturnType<typeof readPackageJson>>,
  repoRoot: string | undefined,
) => {
  return detectPackageType({
    packageDir,
    repoRoot: repoRoot ?? packageDir,
    pkgJson,
    declaredType: await readDeclaredPackageType(packageDir),
  })
}

// A config that fails to load is already the failing `infra-kit.config.ts` check; here it only means "not declared".
const declaresStaticServer = async (packageDir: string): Promise<boolean> => {
  const config = await loadAuthoredPackageConfig(packageDir).catch(() => {
    return undefined
  })

  return config?.e2e?.server === 'static'
}

/**
 * Validate a single directory against its rules — a package's `infra-kit.config.ts`, or with
 * `isRoot` the project `infra-kit.json` `audit` block: the config must be present and valid, every required script must be declared, every
 * required file must exist, and (root only) every required turbo task must be
 * defined. When the config fails to load, the rule-based checks are skipped (the
 * rules are unknown) but the `agent-guidance` check still reports, since it reads
 * `CLAUDE.md` rather than the rules. `baseline` selects which under-the-hood
 * defaults apply — package defaults or {@link ROOT_DEFAULT_RULES}.
 *
 * @example
 * const result = await validatePackage('/repo/packages/serverless-config')
 * // result.passed reflects the package's conformance; result.checks lists each check
 * @example
 * // From `audit`, with the workspace adoption state threaded in:
 * await validatePackage(dir, DEFAULT_RULES, { adoption, isRoot: false })
 */
export const validatePackage = async (
  packageDir: string,
  baseline: Readonly<ResolvedPackageRules> = DEFAULT_RULES,
  options: ValidatePackageOptions = {},
): Promise<PackageValidationResult> => {
  const pkgJson = await readPackageJson(packageDir)
  const packageName = pkgJson.name ?? path.basename(packageDir)

  const { checks, rules } = options.isRoot
    ? await checkRootConfig(packageDir, baseline)
    : await checkPackageConfig(packageDir, baseline)

  // Outside the `if (rules)` branch on purpose: a package whose config fails to load still
  // gets its guidance reported. Deliberately not a `requiredFiles` entry either — both
  // consumers override `requiredFiles` wholesale, which would make the rule silently inert.
  if (!options.isRoot) {
    checks.push(checkAgentGuidance(packageDir, options.adoption ?? UNADOPTED))
  }

  if (rules) {
    checks.push(...checkScripts(pkgJson.scripts ?? {}, rules.requiredScripts))
    checks.push(...(await checkFiles(packageDir, rules.requiredFiles)))
    checks.push(...(await checkTurbo(packageDir, rules.turboTasks)))
  }

  // Type-level policy, deliberately outside `rules`: a package cannot opt out of the shared e2e
  // convention by emptying `requiredScripts`, which every consumer did while the checks were "temporarily" off.
  if (!options.isRoot && (await resolvePackageType(packageDir, pkgJson, options.repoRoot)) === 'e2e') {
    checks.push(
      ...(await checkE2e(packageDir, pkgJson.scripts ?? {}, { staticServer: await declaresStaticServer(packageDir) })),
    )
  }

  // Outside `rules` like the e2e convention: an emptied `requiredScripts` must not switch the slot off.
  // Vendor bytes are checksum-guarded and synced from starter, so the wrap cannot be written there.
  if (!options.isRoot && !(options.repoRoot && matchesVendorPackage(options.repoRoot, packageDir))) {
    checks.push(...checkHeavyWrap(packageName, pkgJson.scripts ?? {}))
  }

  // Type-level like the e2e convention: the name is derived from the path, so no package config can waive it.
  if (!options.isRoot && options.repoRoot) {
    checks.push(...checkPackageName(options.repoRoot, packageDir, pkgJson))
  }

  const passed = checks.every((check) => {
    return check.status !== 'fail'
  })

  return { packageDir, packageName, checks, passed }
}
