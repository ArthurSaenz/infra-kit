import process from 'node:process'
import { z } from 'zod'
import { $ } from 'zx'

import {
  NO_OPEN_RELEASE_PRS_OPERATION,
  fetchOpenPRsByHead,
  fetchPRByHead,
  fetchPRByNumber,
  getReleasePRsWithInfo,
} from 'src/integrations/gh'
import type { PRStatus } from 'src/integrations/gh'
import { deleteLocalBranch, deleteRemoteBranch, getCurrentBranch, getProjectRoot } from 'src/integrations/git'
// eslint-disable-next-line ts/no-restricted-imports -- delivery moves to the release tracker last
import { deliverJiraRelease, loadJiraConfigOptional } from 'src/integrations/jira'
// Imported from the leaf module, not the `src/integrations/jira` barrel, and deliberately so:
// `matchesJiraApiError` is a pure `instanceof` guard with no I/O. Tests mock that barrel to stub NETWORK
// calls, and a partial mock drops every export it does not name — so a barrel import both broke
// those tests and, worse, would have silently sent a mocked run down the wrong branch.
// eslint-disable-next-line ts/no-restricted-imports -- delivery moves to the release tracker last
import { matchesJiraApiError } from 'src/integrations/jira/jira-api-error'
import { agentMode, hasAgentMode } from 'src/lib/agent-mode'
import { commandEcho, confirmOrExit } from 'src/lib/command-echo'
import { WORKTREES_DIR_SUFFIX } from 'src/lib/constants'
import { formatZxError } from 'src/lib/errors/format-zx-error'
import { OperationError } from 'src/lib/errors/operation-error'
import { StructuredRefusalError } from 'src/lib/errors/structured-refusal-error'
import { PRODUCTION_BRANCH, resolveGitFlow } from 'src/lib/git-flow'
import type { GitFlow } from 'src/lib/git-flow'
import { assertManagementContext } from 'src/lib/git-guard'
import { logger } from 'src/lib/logger'
import { pickReleaseBranch } from 'src/lib/prompts/release-picker'
import { displayLabel, formatJiraName, formatRcTitle, parseBranchName } from 'src/lib/release-id'
import type { ReleaseId } from 'src/lib/release-id'
import { getBaseBranch, releaseTypeFromBase } from 'src/lib/release-type'
import type { ReleaseType } from 'src/lib/release-type'
import { formatBranchPickerItems, getJiraDescriptions, resolveReleaseBranch } from 'src/lib/release-utils'
import { removeReleaseWorktreeIfPresent } from 'src/lib/worktrees'
import { defineMcpTool, textContent } from 'src/types'
import type { RequiredConfirmedOptionArg } from 'src/types'

import { reportLocalDrift } from './local-drift'
import { assertDeliveryMergesClean } from './merge-preflight'
import { dispatchProdDeployOnce } from './prod-deploy-once'
import type { DeployRun } from './prod-deploy-once'
import { refreshLocalBranches } from './refresh-local-branches'
import { syncMainIntoDev } from './sync-main-into-dev'
import type { DevSyncOutcome } from './sync-main-into-dev'

interface GhReleaseDeliverArgs extends RequiredConfirmedOptionArg {
  version: string
}

/**
 * Wrap a delivery step so its failure logs structured zx fields and surfaces
 * an `OperationError` whose message names the actual step that failed —
 * instead of the previous blanket "merging release branch into dev" message.
 */
const runStep = async <T>(operation: string, remediation: string, fn: () => Promise<T>): Promise<T> => {
  try {
    return await fn()
  } catch (error) {
    // `debug`, not `error`: this rethrows as an OperationError, and `entry/cli.ts` logs any
    // uncaught error at ERROR and exits 1 — so logging here too printed one fault as two red
    // lines. Kept (demoted, not deleted) because the wrapped message renders only the operation
    // and remediation; the cause's stack survives here and is reachable with `--debug`.
    logger.debug({ err: formatZxError(error) }, `Failed to ${operation}`)

    throw new OperationError(error, { operation, remediation })
  }
}

/**
 * Find a MERGED RC PR (dev → main) whose title matches the given version, used
 * to detect that a prior delivery run already merged the RC and we should skip
 * the merge step on resume. Title-matched on purpose: an older MERGED RC PR
 * from a different release must not short-circuit this version's flow.
 */
const fetchMergedRcPRForVersion = async (id: ReleaseId): Promise<PRStatus | null> => {
  const expectedTitle = formatRcTitle(id)

  const result =
    await $`gh pr list --head dev --base main --state merged --json number,state,title,baseRefName,headRefName --limit 20`

  const prs = JSON.parse(result.stdout) as PRStatus[]

  const match = prs.find((pr) => {
    return pr.title === expectedTitle
  })

  return match ?? null
}

/**
 * Find an open dev → main PR, if any. GitHub allows at most one open PR per
 * head/base pair, so an existing open PR here is the RC PR for this release —
 * even if its title was set by a previous (failed) delivery run. Adopting it
 * is what makes the flow recoverable after a mid-run failure.
 */
const fetchOpenDevToMainPR = async (): Promise<PRStatus | null> => {
  const result =
    await $`gh pr list --head dev --base main --state open --json number,state,title,baseRefName,headRefName --limit 5`

  const prs = JSON.parse(result.stdout) as PRStatus[]

  return prs[0] ?? null
}

interface ResolvedTarget {
  selectedReleaseBranch: string
  /** From the PR's base branch — the title is only a label. */
  releaseType: ReleaseType
  /** Bound here so the merge below acts on this PR, not on whatever gh finds on the head later. */
  prNumber: number
}

const resolveTargetFromVersion = async (version: string, flow: GitFlow): Promise<ResolvedTarget> => {
  const selectedReleaseBranch = resolveReleaseBranch(version)
  const open = await fetchOpenPRsByHead(selectedReleaseBranch)

  if (open.length > 1) {
    const numbers = open
      .map((pr) => {
        return `#${pr.number} → ${pr.baseRefName}`
      })
      .join(', ')

    throw new OperationError(undefined, {
      operation: `deliver release ${selectedReleaseBranch}`,
      remediation: `the branch has open PRs to both dev and main (${numbers}); close the one that should not be delivered`,
    })
  }

  // Resume: a prior attempt merged the release PR with --delete-branch, so the head has no open
  // PR and only the any-state lookup still finds the MERGED record.
  const pr = open[0] ?? (await fetchPRByHead(selectedReleaseBranch))

  if (!pr) {
    logger.error(`❌ No PR found for branch ${selectedReleaseBranch}.`)

    throw new OperationError(undefined, {
      operation: `deliver release ${selectedReleaseBranch}`,
      remediation: `confirm a PR exists ('gh pr list --head ${selectedReleaseBranch} --state all')`,
    })
  }

  const releaseType = releaseTypeFromBase(pr.baseRefName, flow)

  if (!releaseType) {
    const bases = flow === 'dev' ? 'dev nor main' : `${PRODUCTION_BRANCH} (this repo's "gitFlow": "main")`
    const retarget = flow === 'dev' ? '<dev|main>' : PRODUCTION_BRANCH

    throw new OperationError(undefined, {
      operation: `deliver release ${selectedReleaseBranch}`,
      remediation: `PR #${pr.number} targets '${pr.baseRefName}', which is ${flow === 'dev' ? 'neither' : 'not'} ${bases}; retarget it ('gh pr edit ${pr.number} --base ${retarget}')`,
    })
  }

  return { selectedReleaseBranch, releaseType, prNumber: pr.number }
}

/** A merged release PR drops off the open list, so the empty refusal must name the resume path. */
const listOpenReleasePRs = async (): ReturnType<typeof getReleasePRsWithInfo> => {
  try {
    return await getReleasePRsWithInfo()
  } catch (error) {
    if (!(error instanceof OperationError) || error.operation !== NO_OPEN_RELEASE_PRS_OPERATION) throw error

    throw new OperationError(error, {
      operation: NO_OPEN_RELEASE_PRS_OPERATION,
      remediation:
        'open a release PR first; to resume a delivery whose PR is already merged, pass the version: infra-kit release deliver --version <version>',
    })
  }
}

const resolveTargetInteractively = async (): Promise<ResolvedTarget> => {
  const releasePRsInfo = await listOpenReleasePRs()

  const branches = releasePRsInfo.map((pr) => {
    return pr.branch
  })

  const releaseTypes = new Map<string, ReleaseType>(
    releasePRsInfo.map((pr) => {
      return [pr.branch, pr.type]
    }),
  )

  commandEcho.setInteractive()

  const descriptions = await getJiraDescriptions()

  const selectedReleaseBranch = await pickReleaseBranch(
    formatBranchPickerItems({ branches, descriptions, types: releaseTypes }),
  )

  const prInfo = releasePRsInfo.find((pr) => {
    return pr.branch === selectedReleaseBranch
  })

  if (!prInfo) {
    logger.error(`❌ Release branch ${selectedReleaseBranch} not found in open PRs.`)

    throw new OperationError(undefined, {
      operation: `deliver release ${selectedReleaseBranch}`,
      remediation: `confirm an open PR exists for ${selectedReleaseBranch} ('gh pr list')`,
    })
  }

  if (prInfo.dualBase) {
    throw new OperationError(undefined, {
      operation: `deliver release ${selectedReleaseBranch}`,
      remediation: `the branch has open PRs to both dev and main; close the one that should not be delivered`,
    })
  }

  return { selectedReleaseBranch, releaseType: prInfo.type, prNumber: prInfo.number }
}

interface MergeReleasePRArgs {
  selectedReleaseBranch: string
  releaseType: ReleaseType
  prNumber: number
  flow: GitFlow
}

const mergeReleasePR = async (args: MergeReleasePRArgs): Promise<void> => {
  const { selectedReleaseBranch, releaseType, prNumber, flow } = args

  const mergeTarget = getBaseBranch(releaseType, flow)

  // Re-probed by number, and merged by number below: the target was resolved before an
  // interactive confirm of unbounded duration, and `gh pr merge <branch>` would run its own
  // head lookup — so a PR opened or retargeted meanwhile could be the one that merges.
  const releasePr = await fetchPRByNumber(prNumber)

  if (releasePr.state === 'MERGED') {
    logger.info(`✓ Release PR ${selectedReleaseBranch} already merged — skipping`)

    return
  }

  if (releasePr.state === 'CLOSED') {
    throw new OperationError(undefined, {
      operation: `merge release PR ${selectedReleaseBranch} into ${mergeTarget}`,
      remediation: `the PR is closed without merge; reopen it or create a new release`,
    })
  }

  if (releasePr.baseRefName !== mergeTarget || releasePr.headRefName !== selectedReleaseBranch) {
    throw new OperationError(undefined, {
      operation: `merge release PR #${prNumber} ${selectedReleaseBranch} into ${mergeTarget}`,
      remediation: `PR #${prNumber} now reads ${releasePr.headRefName} → ${releasePr.baseRefName}; it changed since it was resolved — re-run the command`,
    })
  }

  await runStep(
    `merge release PR #${prNumber} ${selectedReleaseBranch} into ${mergeTarget}`,
    `check 'gh pr view ${prNumber}' for mergeability and required reviews`,
    async () => {
      await $`gh pr merge ${prNumber} --squash --admin --delete-branch`
    },
  )
}

const resolveRcPRNumber = async (id: ReleaseId): Promise<number> => {
  const selectedLabel = displayLabel(id)
  const expectedTitle = formatRcTitle(id)
  const existingOpen = await fetchOpenDevToMainPR()

  // Adopt any existing open dev→main PR. GitHub permits only one open PR per
  // head/base pair, so a stale open RC PR (left behind by a prior failed run
  // — the single most common cause of "Error merging release branch into
  // dev") blocks `gh pr create`. Retitle it instead of fighting it.
  if (existingOpen) {
    const rcNumber = existingOpen.number

    if (existingOpen.title !== expectedTitle) {
      logger.info(
        `Adopting open dev → main PR #${rcNumber} ("${existingOpen.title}") and retitling for ${selectedLabel}`,
      )

      await runStep(
        `retitle dev → main PR #${rcNumber} to "${expectedTitle}"`,
        `update manually: gh pr edit ${rcNumber} --title "${expectedTitle}"`,
        async () => {
          await $`gh pr edit ${rcNumber} --title ${expectedTitle}`
        },
      )
    }

    return rcNumber
  }

  await runStep(
    `create RC PR (dev → main) for ${selectedLabel}`,
    `run 'gh pr create --base main --head dev' manually to surface the underlying error (e.g. no commits between dev and main)`,
    async () => {
      await $`gh pr create --base main --head dev --title ${expectedTitle} --body ""`
    },
  )

  const created = await fetchOpenDevToMainPR()

  if (!created) {
    throw new OperationError(undefined, {
      operation: `look up RC PR for ${selectedLabel}`,
      remediation: `verify the RC PR was created ('gh pr list --head dev --base main')`,
    })
  }

  return created.number
}

const ensureRcPRMerged = async (id: ReleaseId): Promise<void> => {
  const selectedLabel = displayLabel(id)
  const alreadyMerged = await fetchMergedRcPRForVersion(id)

  if (alreadyMerged) {
    logger.info(`✓ RC PR for ${selectedLabel} already merged into main — skipping`)

    return
  }

  const rcNumber = await resolveRcPRNumber(id)

  await runStep(
    `merge RC PR #${rcNumber} (dev → main) for ${selectedLabel}`,
    `check 'gh pr view ${rcNumber}' for mergeability and required reviews`,
    async () => {
      await $`gh pr merge ${rcNumber} --squash --admin`
    },
  )
}

/**
 * The PR whose merge put the release on `main`: the RC PR for a regular release in flow `dev`,
 * the release PR otherwise. Looked up after the merge so a resume finds the RC PR a prior run merged.
 */
const resolveLandingPrNumber = async (plan: DeliveryPlan): Promise<number> => {
  if (!plan.viaIntegration) return plan.prNumber

  const rc = await fetchMergedRcPRForVersion(plan.releaseId)

  if (!rc) {
    const label = displayLabel(plan.releaseId)

    throw new OperationError(undefined, {
      operation: `find the dev → main PR that landed ${label} on main`,
      remediation: `find it ('gh pr list --head dev --base main --state merged') and retitle it: gh pr edit <number> --title "${formatRcTitle(plan.releaseId)}", then resume: ${plan.resumeCommand}`,
    })
  }

  return rc.number
}

/**
 * Best-effort cleanup of the delivered release branch, locally and on `origin`.
 *
 * Idempotent backstop to `gh pr merge --delete-branch` (in `mergeReleasePR`):
 * that flag is skipped when the release PR was already merged on a prior
 * attempt, so an idempotent re-run would otherwise leave the branch behind.
 * Each delete is isolated — a failure (e.g. the branch checked out in a stray
 * worktree, or a remote hiccup) logs a warning naming the branch and never
 * aborts delivery, since the irreversible merge and deploy already happened.
 */
const removeDeliveredReleaseBranch = async (branch: string, flow: GitFlow): Promise<void> => {
  try {
    // `deleteLocalBranch` skips the current branch silently; delivery never switches away, so say so.
    if ((await getCurrentBranch()) === branch) {
      const integration = flow === 'dev' ? 'dev' : PRODUCTION_BRANCH

      logger.warn(
        `Local '${branch}' is checked out here, so it was not deleted. Run: git switch ${integration} && git branch -D ${branch}`,
      )
    } else {
      await deleteLocalBranch(branch)
    }
  } catch (error) {
    logger.warn({ err: formatZxError(error) }, `Failed to delete local branch ${branch} (non-blocking)`)
  }

  try {
    await deleteRemoteBranch(branch)
  } catch (error) {
    logger.warn({ err: formatZxError(error) }, `Failed to delete remote branch ${branch} (non-blocking)`)
  }
}

const deliverJiraReleaseSafely = async (id: ReleaseId): Promise<void> => {
  const jiraConfig = await loadJiraConfigOptional()

  if (!jiraConfig) {
    logger.info('🔔 Jira is not configured, skipping Jira release delivery')

    return
  }

  try {
    // Jira fix version name: `v1.2.3` | `<name>` — must match create-time formatJiraName.
    const versionName = formatJiraName(id)

    await deliverJiraRelease({ versionName }, jiraConfig)
  } catch (error) {
    // Stays ERROR while the command continues: the residue is durable and user-visible — the fix
    // version is left unreleased in Jira after the PR has already merged and deployed, so someone
    // must go finish it by hand. Naming the credentials matters here more than anywhere: this runs
    // late in `release deliver`, long past the point where the run can be retried from the top.
    const hint =
      matchesJiraApiError(error) && error.kind === 'auth'
        ? ' — reissue the Atlassian API token and update JIRA_TOKEN'
        : ''

    logger.error({ err: formatZxError(error) }, `Failed to deliver Jira release (non-blocking)${hint}`)
  }
}

interface DeliveryPlan extends MergeReleasePRArgs {
  releaseId: ReleaseId
  viaIntegration: boolean
  cwd: string
  resumeCommand: string
}

interface DeliveryOutcome {
  deployRun: DeployRun
  devSync: DevSyncOutcome | 'none'
}

/** Every post-confirm failure names the resume command once, whichever step threw it. */
const withResumeCommand = (error: unknown, plan: DeliveryPlan): OperationError => {
  const resume = `then resume: ${plan.resumeCommand}`

  if (!(error instanceof OperationError)) {
    return new OperationError(error, {
      operation: `deliver release ${plan.selectedReleaseBranch}`,
      remediation: resume,
    })
  }

  if (error.remediation?.includes(plan.resumeCommand)) return error

  return new OperationError(error.cause ?? error, {
    operation: error.operation,
    remediation: [error.remediation, resume].filter(Boolean).join(' — '),
    stderrExcerpt: error.stderrExcerpt,
  })
}

/**
 * The sync runs before the prod dispatch so the dispatch is the last step that can fail a
 * delivery; a resume then skips the merges, the sync, and a dispatch a prior run already made.
 */
const deliverySteps = async (plan: DeliveryPlan): Promise<DeliveryOutcome> => {
  const { selectedReleaseBranch, flow, releaseId, viaIntegration, cwd, resumeCommand } = plan
  // `worktreeDir` is re-derived here (rather than exposed by the helper) so the messages below can
  // name the exact path, matching this command's original wording; `removeReleaseWorktreeIfPresent`
  // recomputes it internally for the same reason it needs it for the actual `removeWorktrees` call.
  const deliverWorktreeDir = `${await getProjectRoot()}${WORKTREES_DIR_SUFFIX}`

  await removeReleaseWorktreeIfPresent(selectedReleaseBranch, {
    operation: `remove worktree for ${selectedReleaseBranch} before merge`,
    remediation: `run manually: git worktree remove ${deliverWorktreeDir}/${selectedReleaseBranch} (use --force if uncommitted changes)`,
  })

  await mergeReleasePR(plan)

  if (viaIntegration) {
    await ensureRcPRMerged(releaseId)
  }

  const devSync = flow === 'dev' ? await syncMainIntoDev({ cwd, resumeCommand }) : 'none'
  const landingPrNumber = await resolveLandingPrNumber(plan)
  const deployRun = await dispatchProdDeployOnce({ cwd, landingPrNumber, resumeCommand })

  await removeDeliveredReleaseBranch(selectedReleaseBranch, flow)

  $.quiet = false

  await deliverJiraReleaseSafely(releaseId)

  return { deployRun, devSync }
}

const runDeliverySteps = async (plan: DeliveryPlan): Promise<DeliveryOutcome> => {
  try {
    return await deliverySteps(plan)
  } catch (error) {
    throw withResumeCommand(error, plan)
  }
}

const resumeHint = (branch: string, releaseMerged: boolean): string => {
  return releaseMerged
    ? `Resume delivery of ${branch} to production? Its PR is already merged; completed steps are skipped.`
    : `Are you sure you want to deliver version ${branch} to production?`
}

/**
 * Deliver a release branch to production. Every post-confirm step is idempotent — a merged PR,
 * a synced `dev` and an already dispatched prod deploy are each detected and skipped — so
 * re-running after a mid-flight failure picks up where it stopped. A failure names the failing
 * operation, the subprocess stderr and the resume command.
 *
 * Delivery never depends on local `main`/`dev`. After a success it fast-forwards them to origin when
 * that is safe, and leaves them as is otherwise.
 */
export const ghReleaseDeliver = async (args: GhReleaseDeliverArgs) => {
  const { version, confirmedCommand } = args

  // Branch-agnostic (operates on release/RC PRs via gh and on origin refs, never switching
  // branches), so only the worktree + clean-tree legs apply.
  await assertManagementContext({ operation: 'deliver release' })

  const flow = await resolveGitFlow()

  const { selectedReleaseBranch, releaseType, prNumber } = version
    ? await resolveTargetFromVersion(version, flow)
    : await resolveTargetInteractively()

  // Only a regular release of the dev flow lands on `dev` first; everything else merges straight
  // into `main`, so there is no RC PR to promote and no `dev` to sync back.
  const viaIntegration = flow === 'dev' && releaseType !== 'hotfix'

  // selectedReleaseBranch is always a release branch (operator ref strictly
  // parsed, or picked from discovery-filtered choices) so this cannot be null.
  const releaseId = parseBranchName(selectedReleaseBranch)

  if (!releaseId) {
    throw new OperationError(undefined, {
      operation: `deliver release ${selectedReleaseBranch}`,
      remediation: 'pass a version (e.g. "1.2.5") or a release name (e.g. "checkout-redesign")',
    })
  }

  const selectedVersion = displayLabel(releaseId)

  commandEcho.addOption('--version', selectedVersion)
  logger.info(`Delivering ${releaseId.kind === 'name' ? 'named release' : 'version'} ${selectedReleaseBranch}`)

  // CLI-only, decided per site rather than in the shared helper: `confirmOrExit` short-circuits on
  // `confirmedCommand` and must keep doing so for every other command's `--yes`. Delivering to
  // production is the one action no agent confirms for a human, `--yes` or not — the same line
  // `mcpExposed: false` draws for this command in the catalog. Humans keep `--yes` unchanged.
  if (hasAgentMode()) {
    throw new StructuredRefusalError({ status: 'refused', agentMode: agentMode.source }, 2, {
      operation: `deliver release ${selectedReleaseBranch}`,
      remediation:
        'ask a human to run `infra-kit release deliver` from their own shell — delivery is never confirmed by an agent',
      stderrExcerpt: 'release deliver is CLI-only: refused in agent mode regardless of --yes',
    })
  }

  const releaseMerged = (await fetchPRByNumber(prNumber)).state === 'MERGED'
  const cwd = process.cwd()

  // Before the confirm, so a conflict costs nothing: past it, the first failing merge leaves a
  // half-delivered release.
  await assertDeliveryMergesClean({
    releaseBranch: selectedReleaseBranch,
    viaIntegration,
    syncsDev: flow === 'dev',
    releaseMerged,
    rcMerged: viaIntegration && (await fetchMergedRcPRForVersion(releaseId)) !== null,
  })

  const localBranches = flow === 'dev' ? [PRODUCTION_BRANCH, 'dev'] : [PRODUCTION_BRANCH]

  await reportLocalDrift(cwd, localBranches)

  await confirmOrExit(confirmedCommand, resumeHint(selectedReleaseBranch, releaseMerged))

  // Track --yes flag if confirmation was interactive (user confirmed)
  commandEcho.addOption('--yes', true)

  $.quiet = true

  const { deployRun, devSync } = await runDeliverySteps({
    selectedReleaseBranch,
    releaseType,
    prNumber,
    flow,
    releaseId,
    viaIntegration,
    cwd,
    resumeCommand: `infra-kit release deliver --version ${selectedVersion} --yes`,
  })

  // Outside the resume wrapper: it never throws, and nothing it finds can fail a finished delivery.
  await refreshLocalBranches(cwd, localBranches)

  logger.info(`Successfully delivered ${selectedReleaseBranch} to production!`)

  commandEcho.print()

  const structuredContent = {
    releaseBranch: selectedReleaseBranch,
    version: selectedVersion,
    type: releaseType,
    success: true,
    deployRun,
    devSync,
  }

  return {
    content: textContent(JSON.stringify(structuredContent, null, 2)),
    structuredContent,
  }
}

// MCP Tool Registration
export const ghReleaseDeliverMcpTool = defineMcpTool({
  name: 'gh-release-deliver',
  description:
    'Deliver a release to production. For a repo with "gitFlow": "main" (no dev branch, no RC PR, no back-sync): squash-merges the release branch to main and dispatches the deploy-all workflow. For hotfixes in the dev flow: squash-merges the release branch to main, syncs main into dev, then dispatches the deploy-all workflow. For regular releases: squash-merges to dev, opens an RC PR, merges dev into main, syncs main into dev, then dispatches the deploy-all workflow. Delivery never depends on local main/dev: the main → dev sync works on origin refs only. After a successful delivery, local main/dev are fast-forwarded to origin when that is safe and left as is otherwise (unpushed commits, local changes in the way, checked out in another worktree); nothing is pushed. Also releases the matching Jira fix version if Jira is configured. Dispatches the deploy workflow fire-and-forget — the tool returns once the workflow is accepted by GitHub, not when the deployment finishes. Every step is idempotent: re-running after a partial failure skips PRs that are already merged and a prod deploy already dispatched for this delivery. Irreversible production operation: the confirmation prompt is auto-skipped for MCP calls, so the caller is responsible for gating. "version" is required when invoked via MCP (the picker is unreachable without a TTY).',
  // The catalog's declaration must match the `confirmOrExit` call this command already makes; under
  // agent mode deliver is refused outright regardless of `--yes`. Not read at runtime.
  requiresHumanConfirm: true,
  inputSchema: {
    version: z
      .string()
      .describe(
        'Accepts a release version (e.g. "1.2.5") OR a release name (e.g. "checkout-redesign") to deliver to production. Required for MCP calls.',
      ),
  },
  outputSchema: {
    releaseBranch: z.string().describe('The release branch that was delivered'),
    version: z.string().describe('The version that was delivered'),
    type: z.enum(['regular', 'hotfix']).describe('Release type'),
    success: z.boolean().describe('Whether the delivery was successful'),
    deployRun: z
      .object({
        id: z.number().nullable(),
        url: z.string().nullable(),
        reused: z.boolean(),
        conclusion: z.string().nullable(),
      })
      .describe(
        'The prod deploy-all run: reused=true when a run dispatched earlier for this delivery was found (id/url/conclusion from it); reused=false with null fields when this call dispatched one',
      ),
    devSync: z
      .enum(['merged', 'fast-forward', 'up-to-date', 'none'])
      .describe('How origin/main reached origin/dev; "none" in a "gitFlow": "main" repo'),
  },
  handler: ghReleaseDeliver,
})
