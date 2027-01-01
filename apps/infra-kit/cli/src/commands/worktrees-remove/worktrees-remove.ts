import { z } from 'zod'

import { getReleasePRsWithInfo } from 'src/integrations/gh'
import { getCurrentWorktrees, getProjectRoot } from 'src/integrations/git'
import { orcaCallerInsideTargets } from 'src/integrations/orca'
import { agentMode, hasAgentMode } from 'src/lib/agent-mode'
import { commandEcho, confirmOrExit } from 'src/lib/command-echo'
import { WORKTREES_DIR_SUFFIX } from 'src/lib/constants'
import { matchesCommandDeclined } from 'src/lib/errors/command-declined-error'
import { matchesPromptCancellation } from 'src/lib/errors/is-prompt-cancellation'
import { OperationError } from 'src/lib/errors/operation-error'
import { StructuredRefusalError } from 'src/lib/errors/structured-refusal-error'
import { assertManagementContext } from 'src/lib/git-guard'
import { getInfraKitConfig } from 'src/lib/infra-kit-config'
import { logger } from 'src/lib/logger'
import { pickReleaseBranches } from 'src/lib/prompts/release-picker'
import { formatBranchName, parseReleaseRef } from 'src/lib/release-id'
import type { ReleaseType } from 'src/lib/release-type'
import { formatBranchPickerItems, getJiraDescriptions, releaseBranchLabels } from 'src/lib/release-utils'
import {
  logRemovalResults,
  removeWorktrees,
  resolveExistingFeatureBranch,
  toFeatureBranch,
  toRemovalToolResult,
} from 'src/lib/worktrees'
import { defineMcpTool, textContent } from 'src/types'
import type { RequiredConfirmedOptionArg } from 'src/types'

import { worktreesRemoveSelf } from './remove-self'

// Constants
interface WorktreeManagementArgs extends RequiredConfirmedOptionArg {
  all?: boolean
  versions?: string
  /** Comma-separated feature names (`checkout-v2` or `feature/checkout-v2`). */
  feature?: string
  /** Remove the worktree this command runs in; the removal is handed to an Orca tab of the main checkout. */
  self?: boolean
}

/**
 * Under agent mode the branch picker is unreachable, so a bulk removal would run without any human
 * gate. `all` is intentionally absent from this tool's inputSchema; guard the shared handler too so a
 * direct/agent call can never fan out to every worktree. Require agent callers to name targets
 * explicitly via `versions`. No-op for a human at a TTY.
 */
const assertAgentRemovalInput = (input: { all?: boolean; versions?: string; feature?: string }): void => {
  if (!hasAgentMode()) return

  // Structured (exit 2, nothing ran): an agent reads `refused` as "this door is closed here" and
  // `argument_required` as "re-run with --versions".
  if (input.all) {
    throw new StructuredRefusalError({ status: 'refused', agentMode: agentMode.source }, 2, {
      operation: 'remove worktrees',
      remediation: 'name targets explicitly via --versions <refs>; bulk --all removal is disabled under agent mode',
      stderrExcerpt: '--all is not permitted for worktrees remove under agent mode',
    })
  }

  if (!input.versions && !input.feature) {
    throw new StructuredRefusalError(
      { status: 'argument_required', argument: 'versions', agentMode: agentMode.source },
      2,
      {
        operation: 'remove worktrees',
        remediation:
          'pass --versions <refs> (comma-separated release versions/names) or --feature <names> on the re-run — `infra-kit worktrees list --json` lists them',
        stderrExcerpt: 'worktrees remove under agent mode requires --versions or --feature',
      },
    )
  }
}

/**
 * Every named target must be an active release worktree. Without this an unmatched version builds a
 * path that does not exist; `removeWorktrees` (Promise.allSettled) swallows the failure and reports a
 * no-op as success. Validate all-or-nothing BEFORE removing anything so a typo fails loudly on the
 * `--versions` / `--feature` paths. The `all` and interactive-picker
 * paths select from `currentWorktrees`, so this is a no-op for them.
 */
const assertTargetsExist = (selected: string[], currentWorktrees: string[]): void => {
  const unmatched = selected.filter((branch) => {
    return !currentWorktrees.includes(branch)
  })

  if (unmatched.length > 0) {
    throw new OperationError(undefined, {
      operation: 'remove worktrees',
      remediation: `no active worktree for: ${unmatched.join(', ')}. Run 'infra-kit worktrees list' to see current worktrees`,
      stderrExcerpt: `unmatched worktree target(s): ${unmatched.join(', ')}`,
    })
  }
}

/**
 * The removal closes every Orca terminal of each target before `git worktree remove` — including the
 * one running this command, if it sits inside a target. Checked ONCE for the whole batch, before the
 * confirm and before any git call, because `removeWorktrees` runs branches under `Promise.all` and
 * never rejects. `cd` / `-C` are not a remediation: `ORCA_WORKTREE_ID` is per-terminal env and does
 * not follow the cwd.
 */
export const assertCallerOutsideOrcaTargets = async (worktreeDir: string, branches: string[]): Promise<void> => {
  const inside = await orcaCallerInsideTargets(
    branches.map((branch) => {
      return `${worktreeDir}/${branch}`
    }),
  )

  if (inside === null) return

  throw new StructuredRefusalError(
    { status: 'refused', reason: 'orca_caller_inside_target', agentMode: agentMode.source },
    2,
    {
      operation: 'remove worktrees',
      remediation: `re-run from a terminal that is not an Orca pane of ${inside} (a non-Orca terminal, or another worktree's row)`,
      stderrExcerpt: `this command runs inside an Orca terminal of ${inside}, which the removal would close`,
    },
  )
}

const parseVersionTargets = (versions: string | undefined): string[] => {
  if (!versions) return []

  return versions.split(',').map((v) => {
    return formatBranchName(parseReleaseRef(v.trim()))
  })
}

/** Matched case-insensitively against the open worktrees, so `Checkout V2` finds `feature/checkout-v2`. */
const parseFeatureTargets = (feature: string | undefined, featureWorktrees: string[]): string[] => {
  if (!feature) return []

  return feature
    .split(',')
    .filter((name) => {
      return name.trim() !== ''
    })
    .map((name) => {
      return resolveExistingFeatureBranch(name, featureWorktrees) ?? toFeatureBranch(name)
    })
}

const addTargetOptions = (branches: string[]): void => {
  const features = branches.filter((branch) => {
    return branch.startsWith('feature/')
  })

  const releases = branches.filter((branch) => {
    return !features.includes(branch)
  })

  if (releases.length > 0) commandEcho.addOption('--versions', releaseBranchLabels(releases))

  if (features.length > 0) {
    commandEcho.addOption(
      '--feature',
      features
        .map((branch) => {
          return branch.replace(/^feature\//, '')
        })
        .join(','),
    )
  }
}

/**
 * Manage git worktrees for release and feature branches
 * Creates worktrees for active release branches and removes unused ones
 */
export const worktreesRemove = async (options: WorktreeManagementArgs) => {
  const { confirmedCommand, all, versions, feature, self } = options

  // Before the management guard: --self runs from inside a linked worktree by definition.
  if (self) {
    if (all || versions || feature) {
      throw new OperationError(undefined, {
        operation: 'remove worktrees',
        remediation: 'pass --self alone, or name targets with --versions / --feature',
        stderrExcerpt: '--self cannot be combined with --all, --versions or --feature',
      })
    }

    return worktreesRemoveSelf(confirmedCommand)
  }

  // Branch-agnostic: `git worktree remove` addresses worktrees by path and never
  // reads HEAD, so only the worktree + clean-tree legs apply.
  await assertManagementContext({ operation: 'remove worktrees' })

  // GUARD (placement is load-bearing): must stay ABOVE the `try` block below — its catch rewraps, and
  // getInfraKitConfig's missing-config throw is a PLAIN Error whose text buildMessage would drop.
  // Must stay BELOW assertManagementContext so a linked-worktree caller still gets the worktree advice.
  // Kept ABOVE assertAgentRemovalInput: "not an infra-kit project" is the more fundamental failure.
  await getInfraKitConfig()

  assertAgentRemovalInput({ all, versions, feature })

  try {
    const [releaseWorktrees, featureWorktrees] = await Promise.all([
      getCurrentWorktrees('release'),
      getCurrentWorktrees('feature'),
    ])

    const currentWorktrees = [...releaseWorktrees, ...featureWorktrees]

    if (currentWorktrees.length === 0) {
      logger.info('ℹ️ No active worktrees to remove')

      commandEcho.print()

      const empty = { removedWorktrees: [], failedWorktrees: [], count: 0 }

      return {
        content: textContent(JSON.stringify(empty, null, 2)),
        structuredContent: empty,
      }
    }

    const projectRoot = await getProjectRoot()

    const worktreeDir = `${projectRoot}${WORKTREES_DIR_SUFFIX}`

    let selectedReleaseBranches: string[] = []

    if (all) {
      selectedReleaseBranches = currentWorktrees
    } else if (versions || feature) {
      selectedReleaseBranches = [...parseVersionTargets(versions), ...parseFeatureTargets(feature, featureWorktrees)]
    } else {
      commandEcho.setInteractive()

      const [descriptions, prInfo] = await Promise.all([getJiraDescriptions(), getReleasePRsWithInfo()])

      const releaseTypes = new Map<string, ReleaseType>(
        prInfo.map((pr) => {
          return [pr.branch, pr.type]
        }),
      )

      selectedReleaseBranches = await pickReleaseBranches(
        [
          ...formatBranchPickerItems({ branches: releaseWorktrees, descriptions, types: releaseTypes }),
          ...featureWorktrees.map((branch) => {
            return { value: branch, label: branch, type: 'feature' }
          }),
        ],
        { required: true },
      )
    }

    assertTargetsExist(selectedReleaseBranches, currentWorktrees)

    // Track --all flag if all branches were selected (either via flag or interactively)
    const allSelected = selectedReleaseBranches.length === currentWorktrees.length

    if (allSelected) {
      commandEcho.addOption('--all', true)
    } else {
      addTargetOptions(selectedReleaseBranches)
    }

    await assertCallerOutsideOrcaTargets(worktreeDir, selectedReleaseBranches)

    // Ask for confirmation
    await confirmOrExit(confirmedCommand, 'Are you sure you want to proceed with these worktree changes?')

    // Track --yes flag if confirmation was interactive (user confirmed)
    if (!confirmedCommand) {
      commandEcho.addOption('--yes', true)
    }

    const removal = await removeWorktrees({
      branches: selectedReleaseBranches,
      worktreeDir,
      projectRoot,
      pruneFolder: allSelected,
    })

    logRemovalResults(removal)

    commandEcho.print()

    // Ordering is load-bearing: the echo line for the branches that DID succeed runs first; only then
    // does a failed branch throw (human) or become a `partial_failure` refusal (`--agent`).
    return toRemovalToolResult({ result: removal, operation: 'remove worktrees' })
  } catch (error) {
    // A cancelled prompt (Ctrl-C / Esc) or a declined confirm is a user back-out, not a failure: let it
    // reach the top-level boundary untouched so it exits cleanly, instead of being
    // logged as an error with a misleading remediation.
    if (matchesPromptCancellation(error) || matchesCommandDeclined(error)) throw error

    // Our own guard failures (unmatched target, `--all` under `--agent`) already carry an actionable
    // remediation;
    // surface them as-is instead of re-wrapping them with the generic message below.
    if (error instanceof OperationError) throw error

    logger.error({ error }, '❌ Error managing worktrees')

    throw new OperationError(error, {
      operation: 'remove worktrees',
      remediation: "check 'git worktree list' for the path; uncommitted changes block removal",
    })
  }
}

// MCP Tool Registration
export const worktreesRemoveMcpTool = defineMcpTool({
  name: 'worktrees-remove',
  description:
    'Remove local git worktrees for the named release branches ("versions") and/or feature branches ("feature"). Over MCP you MUST pass "versions" or "feature" (comma-separated); bulk all=true removal is disabled here (it is a one-shot, unconfirmed wipe of every worktree) — the branch picker and confirmation are unavailable without a TTY. Every named target must be an active worktree, or the call errors without removing anything. What survives: the release and feature branches/commits themselves are never deleted, and the worktrees directory plus its release/feature subfolders are left in place (recreate a worktree with worktrees-add). What is lost: git refuses to remove a worktree with modified tracked files or untracked files, BUT it DOES delete the worktree directory including gitignored contents — a hydrated .env of Doppler secrets (re-fetch with env-load) and build output such as node_modules/dist (needs reinstall/rebuild). When every worktree is removed it also runs "git worktree prune". A branch git refuses to remove is listed in failedWorktrees and the result carries isError; a leftover that git already unregistered and that holds only tool state (.omc/state, .omc/sessions, .DS_Store) is swept automatically. Every Orca terminal open in a removed worktree is closed first; a call made from an Orca terminal INSIDE one of the targets is refused (orca_caller_inside_target) before anything is removed — re-run it from a terminal that is not an Orca pane of that worktree.',
  requiresHumanConfirm: true,
  inputSchema: {
    versions: z
      .string()
      .optional()
      .describe(
        'Comma-separated release versions or names to remove (e.g. "1.2.5, 1.2.6" or "checkout-redesign, 1.2.5"). This or "feature" is required: each must name an active worktree, or the call errors before removing anything.',
      ),
    feature: z
      .string()
      .optional()
      .describe(
        'Comma-separated feature names to remove (e.g. "checkout-v2" or "feature/checkout-v2"). This or "versions" is required; each must name an active feature worktree.',
      ),
    confirm: z
      .boolean()
      .optional()
      .describe('Set true to execute; omit for a dry-run gate that echoes the resolved action.'),
  },
  outputSchema: {
    removedWorktrees: z.array(z.string()).describe('List of removed git worktree branches'),
    failedWorktrees: z
      .array(z.string())
      .describe('Branches whose worktree could NOT be removed (git refused, or an unsweepable leftover remained)'),
    count: z.number().describe('Number of git worktrees removed'),
    handedOff: z
      .object({ branch: z.string(), worktreePath: z.string(), terminal: z.string() })
      .optional()
      .describe('--self only: the worktree whose removal now runs in an Orca tab of the main checkout'),
  },
  handler: worktreesRemove,
})
