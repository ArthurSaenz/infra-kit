import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { z } from 'zod'

// The one source of truth for "does `--fix` repair this row". Imported rather than restated so the
// `fixable` field on the payload cannot drift from the `--fix` code paths, exactly as `report.ts`'s
// own comment requires of its hint.
import { FIXABLE_NAMES } from 'src/commands/doctor/report'
import { agentMode } from 'src/lib/agent-mode'
import { readAutoSetupRecord } from 'src/lib/auto-setup/record'
import { checkClaudeInChrome } from 'src/lib/claude-chrome'
// The probe reports FACTS about an install and can neither name nor run a fix — the same one-way seam
// as the registry import below. `lib/dependency-plan` is the module that turns a probe into a recipe,
// and `doctor` deliberately stops one module short of it.
import { defaultProbeDeps } from 'src/lib/dependency-probe'
import type { ProbeDeps } from 'src/lib/dependency-probe'
// Probe argv only. `doctor` must never import the install recipes: the registry owns "how do I ask this
// tool for its version", `setup-dependency*` owns "what would fix it", and the direction is one-way.
import { specFor } from 'src/lib/dependency-registry'
import type { DependencyId } from 'src/lib/dependency-registry'
// `resolveGitRoot` is the WRITER's gate, imported rather than re-derived so the reader's row set and
// the writer's reach cannot drift apart (see the gate comment beside the plugin rows below).
import { resolveGitRoot } from 'src/lib/git-root'
import { getInfraKitConfigPaths } from 'src/lib/infra-kit-config'
import type { DaemonDeps } from 'src/lib/machine'
import { defineMcpTool, textContent } from 'src/types'

import packageJson from '../../../package.json' with { type: 'json' }
import type { AllowlistCatalogEntry } from './agent-allowlist'
import { allChecksPassed } from './check-result'
import type { CheckResult } from './check-result'
import { agentAllowlistRow, checkAgentMode, checkAutoSetup, checkMergeDevResolutions } from './checks/agent'
import { checkClaudeHooks } from './checks/claude-hooks'
import { checkClaudeCli, checkClaudePlugin, checkEnabledPlugins } from './checks/claude-plugin'
import type { DoctorOrigin } from './checks/claude-plugin'
import { checkCommand } from './checks/command'
import { checkEnvTokensConfigured, checkTokenStorePerms, checkTokenStorePresent } from './checks/env-tokens'
import { checkAgentFiles } from './checks/guidance'
import { checkHeavySlots } from './checks/heavy'
import { checkMachineDaemon } from './checks/machine'
import { checkPortless, pruneStalePortlessRoutes } from './checks/portless'
import type { PortlessCheckDeps } from './checks/portless'
import { checkInfraKitConfigValid, checkLegacyUserGlobalConfig, checkUserOverridePath } from './checks/project-config'
import { checkPnpmWorkspaceVirtualStore, checkZshenvInitialized, checkZshrcInitialized } from './checks/shell'
import { checkOrca, probeDependencyDetails } from './checks/tools'
import { readDoctorConfig } from './doctor-config'

/**
 * The repo root the host-state checks below are asked about, or `null` outside an infra-kit repo.
 * Same gate as {@link checkAgentFiles}: the presence of `infra-kit.json` at the root.
 */
const resolveCheckedRepoRoot = async (): Promise<string | null> => {
  try {
    const mainConfigPath = (await getInfraKitConfigPaths()).main

    return fs.existsSync(mainConfigPath) ? path.dirname(mainConfigPath) : null
  } catch {
    return null
  }
}

/**
 * Check installation and authentication status of gh, doppler, and aws CLIs
 */
export const doctor = async (
  options: {
    fix?: boolean
    probeDeps?: ProbeDeps
    portlessDeps?: PortlessCheckDeps
    /** Machine-daemon seams for tests; production omits it. */
    machineDeps?: DaemonDeps
    /** The command catalog the `Agent allowlist` row matches against; without it the row is a `skip`. */
    catalog?: readonly AllowlistCatalogEntry[]
  } = {},
) => {
  // ONE read, before anything is dispatched: the checks below used to reset the shared config cache
  // concurrently from inside the `Promise.all`. See `readDoctorConfig`.
  const read = await readDoctorConfig()
  // Started here and awaited inside `withDetail`, so the probe runs ALONGSIDE the ~95 checks rather
  // than in front of them.
  const details = probeDependencyDetails(options.probeDeps ?? defaultProbeDeps())

  const withDetail = async (id: DependencyId, check: Promise<CheckResult>): Promise<CheckResult> => {
    const [result, detail] = await Promise.all([check, details])
    const found = detail.get(id)

    return found === undefined ? result : { ...result, detail: found }
  }

  const baseChecks: CheckResult[] = await Promise.all([
    withDetail(
      'brew',
      checkCommand(
        'brew installed',
        specFor('brew').probeArgv,
        'Homebrew is installed',
        'Homebrew is not installed. Install from: https://brew.sh/',
      ),
    ),
    withDetail(
      'git',
      checkCommand('git installed', specFor('git').probeArgv, 'git is installed', 'git is not installed', [
        'brew install git',
      ]),
    ),
    withDetail(
      'gh',
      checkCommand(
        'gh installed',
        specFor('gh').probeArgv,
        'GitHub CLI is installed',
        'GitHub CLI is not installed. Install from: https://cli.github.com/',
      ),
    ),
    checkCommand(
      'gh authenticated',
      ['gh', 'auth', 'status'],
      'GitHub CLI is authenticated',
      'GitHub CLI is not authenticated',
      ['gh auth login'],
    ),
    withDetail(
      'doppler',
      checkCommand(
        'doppler installed',
        specFor('doppler').probeArgv,
        'Doppler CLI is installed',
        'Doppler CLI is not installed. Install from: https://docs.doppler.com/docs/install-cli',
      ),
    ),
    withDetail(
      'aws',
      checkCommand(
        'aws installed',
        specFor('aws').probeArgv,
        'AWS CLI is installed',
        'AWS CLI is not installed. Install from: https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html',
      ),
    ),
    checkCommand(
      'package manager installed',
      ['pnpm', '--version'],
      'Installed: pnpm',
      'pnpm is not installed. Install from: https://pnpm.io/installation',
    ),
    checkCommand(
      'typescript-language-server installed',
      ['typescript-language-server', '--version'],
      'typescript-language-server is installed',
      'typescript-language-server is not installed. Install from: https://github.com/typescript-language-server/typescript-language-server#installing',
    ),
    checkOrca(),
    Promise.resolve(checkZshrcInitialized()),
    Promise.resolve(checkZshenvInitialized()),
    checkPnpmWorkspaceVirtualStore(),
    Promise.resolve(checkInfraKitConfigValid(read)),
    checkTokenStorePresent(),
    checkEnvTokensConfigured(read),
    checkTokenStorePerms(options.fix ?? false),
    checkUserOverridePath(),
    checkLegacyUserGlobalConfig(),
  ])

  const portlessChecks = await checkPortless(options.portlessDeps)

  // `--fix` SWAPS the read-only stale-route check for the one that actually removes them, so the report
  // never prints a "stale route" failure beside the line that just cleaned it up.
  if (options.fix) {
    const pruned = await pruneStalePortlessRoutes()

    const index = portlessChecks.findIndex((check) => {
      return check.name === pruned.name
    })

    if (index >= 0) portlessChecks[index] = pruned
    else portlessChecks.push(pruned)
  }

  // The Claude Code plugin rows read `~/.claude/` and answer from anywhere; the allowlist row is
  // about a PROJECT and so is gated — but NOT on the same predicate as the guidance check. It belongs
  // to any git toplevel that is not `$HOME` (`resolveGitRoot`) — the same set `setup` inspects — while
  // the guidance writer still requires an `infra-kit.json` there. Gating it on `infra-kit.json` too
  // would hide a broad allow in exactly the repos that lack one.
  //
  // `resolveGitRoot` is also what keeps a blank `git rev-parse` from being answered: it returns
  // `null` rather than `''`, so the row is a `skip` instead of a verdict on `process.cwd()`.
  const repoRoot = await resolveCheckedRepoRoot()
  const gitRoot = await resolveGitRoot()
  const origin: DoctorOrigin = { projectDir: process.env.CLAUDE_PROJECT_DIR || null, cwd: process.cwd(), gitRoot }

  const pluginChecks: CheckResult[] = [
    // First in the section: the binary the install step drives. Read the prerequisite before the
    // rows whose failure it explains.
    await checkClaudeCli(),
    ...checkClaudePlugin(repoRoot, origin),
    checkEnabledPlugins(gitRoot),
    checkClaudeInChrome(),
    // `flag` is the resolved source, not a re-parse of argv: `preAction` has already run, and a
    // `--agent` on this very invocation is what set it.
    checkAgentMode({ env: process.env, stdinIsTTY: process.stdin.isTTY === true, flag: agentMode.source === 'flag' }),
    agentAllowlistRow(gitRoot, options.catalog),
    // Last: the generated hooks deny every Bash when `ik-hook` cannot run, so this row reads after the
    // install rows that explain it.
    checkClaudeHooks(gitRoot),
  ]

  const checks: CheckResult[] = [
    ...baseChecks,
    await checkMergeDevResolutions(gitRoot),
    ...portlessChecks,
    await checkHeavySlots(),
    await checkMachineDaemon(packageJson.version, options.machineDeps),
    ...(await checkAgentFiles()),
    ...pluginChecks,
    checkAutoSetup(readAutoSetupRecord(), packageJson.version),
  ]

  // NO rendering here, deliberately. `--json` must be one document on stdout with nothing human mixed
  // in, so the handler returns the payload and the CLI action owns presentation (see `report.ts`).
  //
  // `fixable` and `cliVersion` are here because this payload is what a non-terminal caller reads, and
  // neither is recoverable from it otherwise. The `--fix` hint lives in `report.ts`, which `--json`
  // skips entirely, and fixability is deliberately NOT derivable from a message — `portless routes`
  // names a MANUAL removal command in its failure text while `--fix` owns the row, so a caller
  // reading messages would send a user down the hand-removal path. `cliVersion` is a top-level field
  // rather than a parse of the `CLI version` row's message: a version floor is a comparison, and the
  // failure direction of a slipped parse is "assume the floor is met".
  const structuredContent = {
    checks: checks.map((c) => {
      // `detail` is carried unconditionally, `undefined` on the ~23 rows that have none: a conditional
      // spread would type the array as a UNION and make `row.detail` unreadable at every call site.
      // `JSON.stringify` drops an undefined value, so the rendered payload is identical either way.
      return {
        name: c.name,
        status: c.status,
        message: c.message,
        run: c.run,
        fixable: FIXABLE_NAMES.has(c.name),
        detail: c.detail,
      }
    }),
    allPassed: allChecksPassed(checks),
    cliVersion: packageJson.version,
  }

  return {
    content: textContent(JSON.stringify(structuredContent, null, 2)),
    structuredContent,
  }
}

// MCP Tool Registration
export const doctorMcpTool = defineMcpTool({
  name: 'doctor',
  description:
    'Check installation and authentication status of gh, doppler, and aws CLIs. Read-only: a row marked fixable is one `infra-kit doctor --fix` repairs, and that flag is not reachable from this boundary — report such a row to the human instead.',
  inputSchema: {},
  outputSchema: {
    checks: z
      .array(
        z.object({
          name: z.string().describe('Name of the check'),
          status: z
            .enum(['pass', 'fail', 'warn', 'skip'])
            .describe(
              'Check result; warn is advisory and never fails the run; skip is not evaluated; the message says why; never a failure',
            ),
          message: z.string().describe('Details about the check result'),
          run: z
            .array(z.string())
            .optional()
            .describe('Exact shell lines a human runs to resolve this row, one command each; never run them yourself'),
          fixable: z.boolean().describe('Whether `infra-kit doctor --fix` repairs this row'),
          // Present on the five dependency rows only. `status` answers "resolves on PATH"; this answers
          // the richer question beside it, which is why `present` and `onPath` are both here and can
          // disagree with each other.
          detail: z
            .object({
              manager: z.string().describe('Which package manager owns this install, read from its resolved path'),
              version: z.string().nullable().describe('The version the tool reported, or null'),
              present: z.boolean().describe('The tool is installed somewhere findable — on PATH or not'),
              onPath: z.boolean().describe('The binary resolves on PATH'),
            })
            .optional()
            .describe('Probe facts about an external dependency. Never a fix: no action, no commands'),
        }),
      )
      .describe('List of all check results'),
    allPassed: z.boolean().describe('Whether no check failed (warnings and skips do not count)'),
    cliVersion: z.string().describe('Version of the infra-kit CLI that produced this report'),
  },
  // Read-only on purpose: `--fix` is NOT reachable through this handler, and that is what keeps the
  // catalog's `mutating: false` honest — the ungated-mutating gate reads the flag, not this code.
  handler: () => {
    return doctor()
  },
})
