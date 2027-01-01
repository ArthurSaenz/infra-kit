import path from 'node:path'
import process from 'node:process'
import { z } from 'zod'

import { MARKETPLACE_NAME } from 'src/integrations/claude'
import { getProjectRoot } from 'src/integrations/git'
import { findWorkspaceRoot, resolveAdoption } from 'src/lib/agent-guidance'
import { logger } from 'src/lib/logger'
import { ROOT_DEFAULT_RULES } from 'src/lib/package-config'
import type { ResolvedPackageRules } from 'src/lib/package-config'
import { validatePackage } from 'src/lib/package-validator'
import type { PackageCheck, PackageValidationResult } from 'src/lib/package-validator'
import { inspectLegacyMcpRegistration } from 'src/lib/plugin-pointer'
import { MCP_FILE_NAME } from 'src/lib/plugin-pointer/mcp-registration'
import { findPackageRoot, partitionPackages, readAuditExclude } from 'src/lib/workspace-packages'
import { defineMcpTool, textContent } from 'src/types'

import { checkClaudeHooks } from './claude-hooks-check'
import { checkEmptyRules } from './empty-rules-check'
import { runAuditFix } from './fix'
import type { FixedEntry } from './fix'
import { checkFleetDrift } from './fleet-drift-check'
import { checkPackageGuidanceDrift, checkRootGuidanceDrift } from './guidance-check'
import type { GuidanceFixScope } from './guidance-check'
import { checkMcpProxies } from './mcp-proxy-check'

// TODO [DO]: extract `audit` into its own standalone CLI tool, decoupled from infra-kit.

interface AuditOptions {
  /** Audit every non-vendor workspace package instead of just the current one. */
  all?: boolean
  /** Audit the monorepo root (turbo pipeline + root commands) instead of a package. */
  root?: boolean
  /** Directory to resolve the current package from. Defaults to `process.cwd()`. */
  cwd?: string
  /**
   * Write the guidance block for the audited scope BEFORE checking it. Reachable only as the
   * `--fix` flag: the tool input schema has no `fix` key, which is what keeps the catalog's
   * `mutating: false` honest (see `auditMcpTool`).
   */
  fix?: boolean
  /** With `fix`: scaffold `DESIGN.md` for `frontend`/`mobile` packages that lack one. CLI-only. */
  design?: boolean
}

/** The payload `audit()` returns, and the CLI action reads its exit code out of. */
interface AuditStructuredContent {
  allPassed: boolean
  /** Checks reporting drift that does not fail the audit; `allPassed` ignores them. */
  warnCount: number
  packages: { name: string; passed: boolean; checks: PackageValidationResult['checks'] }[]
  /**
   * Present only on a `--fix` run, which is why it is optional rather than conditionally
   * spread: `entry/program/register/diagnostics.ts` destructures it, so the property has to exist on the type even
   * though the tool `outputSchema` never documents it.
   */
  fixed?: FixedEntry[]
  /** Present only on an `--all` run: the packages `audit.exclude` skipped, repo-relative. */
  excluded?: string[]
}

/**
 * Printed when a single-package fix flips the workspace into adoption. From that moment every
 * OTHER package's `missing` block stops passing, so the run that caused it has to say so.
 */
const ADOPTION_FLIP_LINE =
  'workspace adopted — every other package now needs a CLAUDE.md: run infra-kit audit --fix --all'

/** A directory to audit plus the under-the-hood defaults that apply to it. */
interface AuditTarget {
  dir: string
  baseline?: Readonly<ResolvedPackageRules>
  /**
   * The monorepo root rather than a package. Carried so `validatePackage` can skip the
   * package-scoped `agent-guidance` check: the root `CLAUDE.md` holds the root marker pair.
   */
  isRoot?: boolean
}

/**
 * Resolve which directories to audit, and the baseline defaults each uses:
 * `root` → the monorepo root with {@link ROOT_DEFAULT_RULES}; `all` → every
 * discovered non-vendor package; otherwise the package walked up from cwd.
 */
const resolveTargets = async (options: AuditOptions): Promise<{ targets: AuditTarget[]; excluded?: string[] }> => {
  if (options.root) {
    return { targets: [{ dir: await getProjectRoot(), baseline: ROOT_DEFAULT_RULES, isRoot: true }] }
  }

  if (options.all) {
    const root = await getProjectRoot()
    const { packages, excluded } = await partitionPackages(root, await readAuditExclude())

    return {
      targets: packages.map((dir) => {
        return { dir }
      }),
      excluded: excluded.map((dir) => {
        return path.relative(root, dir).split(path.sep).join('/')
      }),
    }
  }

  return { targets: [{ dir: await findPackageRoot(options.cwd ?? process.cwd()) }] }
}

/**
 * Where the workspace-root walk starts. Repo-wide runs (`--root`, `--all`) already know the
 * project root; a per-package run — the `infra-kit-check` shape turbo runs once per package —
 * starts at its own directory and walks up to `pnpm-workspace.yaml`. Adoption is a property
 * of the workspace, so both shapes must reach the same verdict.
 */
const resolveAdoptionStart = async (options: AuditOptions): Promise<string> => {
  return options.root || options.all ? await getProjectRoot() : (options.cwd ?? process.cwd())
}

/**
 * `audit` on a standalone package must stay soft outside a git repo, so a missing root only costs
 * the path-based e2e inference — a declared `type` or a `@playwright/test` dependency still counts.
 */
const resolveRepoRoot = async (): Promise<string | undefined> => {
  try {
    return await getProjectRoot()
  } catch {
    return undefined
  }
}

/**
 * Print the audit outcome. Passing checks collapse into the summary line — only
 * failures print detail — so a green audit costs one line instead of one per
 * check (this output is read by CI logs and agent loops, where every line is
 * tokens). Returns whether every check passed.
 *
 * @example
 * // green:  ✅ audit passed — 8 checks, 2 targets
 * // red:    [FAIL] travelist-monorepo turbo:test: not defined in turbo.json
 * //         ❌ audit failed — 1/8 checks, 2 targets
 */
const logResults = (results: PackageValidationResult[]): { allPassed: boolean; warnCount: number } => {
  let total = 0
  let failed = 0
  let warned = 0

  for (const result of results) {
    for (const check of result.checks) {
      total += 1

      if (check.status === 'fail') {
        failed += 1

        logger.info(`[FAIL] ${result.packageName} ${check.name}: ${check.message}`)
      } else if (check.status === 'warn') {
        warned += 1

        logger.info(`[WARN] ${result.packageName} ${check.name}: ${check.message}`)
      }
    }
  }

  const allPassed = results.every((result) => {
    return result.passed
  })

  const plural = (count: number, noun: string): string => {
    return `${count} ${noun}${count === 1 ? '' : 's'}`
  }

  const scope = `${plural(total, 'check')}, ${plural(results.length, 'target')}`
  const warnings = warned > 0 ? ` (${plural(warned, 'warning')})` : ''

  logger.info(allPassed ? `✅ audit passed — ${scope}${warnings}` : `❌ audit failed — ${failed}/${scope}${warnings}`)

  return { allPassed, warnCount: warned }
}

/**
 * Run the CLI-only `--fix` branch and print the adoption-flip line when the run switched
 * enforcement on. Returns the entries `audit()` publishes as `structuredContent.fixed`.
 */
const applyFix = async (options: AuditOptions, workspaceRoot: string | null): Promise<FixedEntry[]> => {
  const { fixed, adoptionFlipped } = await runAuditFix(options, workspaceRoot)

  if (adoptionFlipped) logger.info(ADOPTION_FLIP_LINE)

  return fixed
}

/**
 * Root-only, report-only: does `.mcp.json` still carry the `infra-kit` server key? A `pass` row plus
 * one info line; the audit cannot go red on it and `--fix` never touches it.
 *
 * The plugin is skills-only and the skills drive the CLI over Bash, so the key serves nothing any
 * more — it spawns the retired `mcp` stub, which exits at once, so the session shows one failed MCP
 * row. Not fixable here because the file is hand-maintained and holds other people's servers; the
 * deletion is a repo PR.
 *
 * `logResults` prints failures only, so the pass row would be invisible from a terminal; the line
 * is logged here so a human running `ik audit --root` sees the chore, while the row carries it to
 * a `--json` caller. Every other verdict is `doctor`'s business and produces nothing here.
 */
const reportLegacyMcpKey = (root: string): PackageValidationResult | null => {
  if (inspectLegacyMcpRegistration(root).kind !== 'stale') return null

  const message = `${MCP_FILE_NAME} still registers "${MARKETPLACE_NAME}" — delete this key: the plugin no longer serves an MCP server and the entry spawns a retired subcommand that exits immediately (Claude Code lists it as failed). Delete the "${MARKETPLACE_NAME}" entry by hand in a PR, keeping its siblings`

  logger.info(`[INFO] mcp mcp:legacy-key: ${message}`)

  return {
    packageDir: root,
    packageName: 'mcp',
    checks: [{ name: 'mcp:legacy-key', status: 'pass', message }],
    passed: true,
  }
}

/** Which `--fix` invocation regenerates the scope this run audits. */
const guidanceFixScope = (options: AuditOptions): GuidanceFixScope => {
  if (options.root) return 'root'

  return options.all ? 'all' : 'package'
}

/**
 * The drift rows for one target: guidance-block drift (fail at the same version, warn across
 * versions) and empty rule overrides (fail) for every target, plus dependency drift for the root
 * (catalog and pin fail; lockstep warns). `--fix` repairs the catalog and pin kinds of dependency
 * drift; the guidance blocks were already regenerated by `applyFix`.
 */
const collectDriftChecks = async (
  target: AuditTarget,
  options: AuditOptions,
  repoRoot: string | undefined,
): Promise<PackageCheck[]> => {
  const checks = await checkEmptyRules(target.dir, target.isRoot === true)

  if (!target.isRoot) {
    const guidance = await checkPackageGuidanceDrift(target.dir, repoRoot ?? target.dir, guidanceFixScope(options))

    return guidance ? [guidance, ...checks] : checks
  }

  const guidance = checkRootGuidanceDrift(target.dir)
  const { checks: drift, rewritten, unpinned } = await checkFleetDrift(target.dir, options.fix === true)

  for (const file of rewritten) logger.info(`  ${'updated'.padEnd(9)} ${file} (@slip-stream-kit/* → catalog:)`)
  for (const file of unpinned) logger.info(`  ${'updated'.padEnd(9)} ${file} (infra-kit dependency removed)`)

  return [...(guidance ? [guidance] : []), ...checks, ...drift]
}

/**
 * Audit the monorepo root (`root`), every non-vendor workspace package (`all`),
 * or the package resolved by walking up from the working directory (default —
 * the shape used by a package's `"infra-kit-check": "pnpm exec infra-kit audit"` script). The
 * returned `structuredContent.allPassed` lets the CLI set a non-zero exit code so
 * the audit fails CI; this function never calls `process.exit`, it returns a result.
 *
 * @example
 * // CLI inside packages/serverless-config: `infra-kit audit`
 * await audit()              // audits the current package
 * await audit({ all: true }) // audits every non-vendor workspace package
 * await audit({ root: true }) // audits the monorepo root (turbo + root commands)
 */
export const audit = async (options: AuditOptions = {}) => {
  const workspaceRoot = findWorkspaceRoot(await resolveAdoptionStart(options))
  // Fix first, check second — the `eslint --fix` model. `runAuditFix` re-probes adoption after
  // writing, so the `resolveAdoption` below sees the files this run just created.
  const fixed = options.fix ? await applyFix(options, workspaceRoot) : undefined
  const { targets, excluded } = await resolveTargets(options)

  if (excluded && excluded.length > 0) {
    logger.info(
      `${excluded.length} package${excluded.length === 1 ? '' : 's'} excluded by infra-kit.json audit.exclude`,
    )
  }

  const adoption = await resolveAdoption(workspaceRoot)

  const repoRoot = await resolveRepoRoot()
  const results: PackageValidationResult[] = []

  for (const target of targets) {
    const result = await validatePackage(target.dir, target.baseline, { adoption, isRoot: target.isRoot, repoRoot })

    result.checks.push(...(await collectDriftChecks(target, options, repoRoot)))

    // Recomputed so a drift row that is ever promoted to `fail` reddens its target without another edit here.
    result.passed = result.checks.every((check) => {
      return check.status !== 'fail'
    })

    results.push(result)
  }

  if (options.root) {
    // Root audit also keeps `.mcp.json`'s ik-mcp entries in step with the `mcp` block. With
    // `--fix` it rewrites drifted owned entries; it never removes anything (see mcp-proxy-check).
    const proxyResult = await checkMcpProxies(targets[0]!.dir, options.fix === true)

    if (proxyResult) {
      results.push(proxyResult)
    }

    // The generated Claude Code hooks. Null (no row) in a legacy-only repo, so the check is dormant
    // until a repo is migrated; `--fix` regenerates only in a source (see claude-hooks-check).
    const hooksResult = await checkClaudeHooks(targets[0]!.dir, options.fix === true)

    if (hooksResult) {
      results.push(hooksResult)
    }

    // And REPORTS a leftover `infra-kit` key beside it — a pass row and one info line, never a
    // failure and never a `--fix`: the key is a pending repo chore, deleted by hand in a PR.
    const legacyResult = reportLegacyMcpKey(targets[0]!.dir)

    if (legacyResult) {
      results.push(legacyResult)
    }
  }

  const { allPassed, warnCount } = logResults(results)

  const structuredContent: AuditStructuredContent = {
    allPassed,
    warnCount,
    packages: results.map((result) => {
      return {
        name: result.packageName,
        passed: result.passed,
        checks: result.checks,
      }
    }),
  }

  // Assigned rather than spread so the key is ABSENT on a non-fix run: `outputSchema` does not
  // document `fixed`, and it stays accurate for the handler's own result only while a fix-less
  // call never produces one.
  if (fixed) structuredContent.fixed = fixed
  if (excluded) structuredContent.excluded = excluded

  return {
    content: textContent(JSON.stringify(structuredContent, null, 2)),
    structuredContent,
  }
}

const auditInputSchema = {
  all: z.boolean().optional().describe('Audit every non-vendor workspace package'),
  root: z.boolean().optional().describe('Audit the monorepo root (turbo pipeline + root commands)'),
}

const auditOutputSchema = {
  allPassed: z.boolean().describe('Whether every audited package passed all checks (warnings do not fail it)'),
  warnCount: z.number().int().describe('How many checks reported a warning'),
  packages: z
    .array(
      z.object({
        name: z.string(),
        passed: z.boolean(),
        checks: z.array(
          z.object({
            name: z.string(),
            status: z.enum(['pass', 'warn', 'fail']),
            message: z.string(),
          }),
        ),
      }),
    )
    .describe('Per-package check results'),
  excluded: z
    .array(z.string())
    .optional()
    .describe('On an `all` run: the repo-relative packages infra-kit.json `audit.exclude` skipped'),
}

// MCP Tool Registration
export const auditMcpTool = defineMcpTool({
  name: 'audit',
  description:
    'Audit packages against infra-kit.config.ts rules (config present and valid, required scripts, required files, and turbo tasks for the root). Defaults to the current package; all=true audits every non-vendor workspace package; root=true audits the monorepo root.',
  inputSchema: auditInputSchema,
  outputSchema: auditOutputSchema,
  // Read-only on purpose: `--fix` and `--design` are NOT reachable through this handler, and that is
  // what keeps the catalog's `mutating: false` honest.
  //
  // The catalog's `mutating: false` for `audit` stays accurate ONLY while this handler forwards
  // `params.all` / `params.root` BY FIELD and `auditInputSchema` carries no `fix` key. Either a
  // bare `handler: audit` or a `fix` key added to the schema would make the tool mutating while
  // `command-catalog.test.ts`'s fail-closed ungated-mutating gate stayed green — that gate reads
  // the catalog's `mutating` flag, which nothing recomputes from this handler.
  handler: (params) => {
    return audit({ all: params.all, root: params.root })
  },
})
