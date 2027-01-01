import { dispatchWorkflow, fetchPRMergeInfo, listDispatchRuns } from 'src/integrations/gh'
import type { WorkflowRun } from 'src/integrations/gh'
import { fetchOriginBranches, hasAncestorCommit, revParseVerify } from 'src/integrations/git'
import { OperationError } from 'src/lib/errors/operation-error'
import { logger } from 'src/lib/logger'

const DEPLOY_WORKFLOW = 'deploy-all.yml'
const DISPATCH_COMMAND = 'gh workflow run deploy-all.yml --ref main -f environment=prod'
const ENV_MARKER = /\[([\w-]+)\]/g
const ACTIVE_STATUSES = new Set(['queued', 'waiting', 'requested', 'pending', 'in_progress'])

export type DeployRunEnv = 'prod' | 'other' | 'unknown'
export type DeployRunOutcome = 'active' | 'succeeded' | 'failed'

export interface DeployRun {
  id: number | null
  url: string | null
  reused: boolean
  conclusion: string | null
}

/** Reads the `[<env>]` marker the generated `deploy-all.yml` run-name carries — gh does not expose inputs. */
export const classifyDeployRunEnv = (displayTitle: string): DeployRunEnv => {
  const markers = [...displayTitle.matchAll(ENV_MARKER)].map((match) => {
    return match[1]
  })

  if (markers.length === 0) return 'unknown'

  return markers.includes('prod') ? 'prod' : 'other'
}

/**
 * Only an active or successful run counts as delivered. Anything else — a failure, a cancel, or a
 * status gh may add later — refuses: a failed deploy may have partly applied, so the human decides.
 */
export const classifyRunOutcome = (run: Pick<WorkflowRun, 'status' | 'conclusion'>): DeployRunOutcome => {
  if (ACTIVE_STATUSES.has(run.status)) return 'active'

  return run.status === 'completed' && run.conclusion === 'success' ? 'succeeded' : 'failed'
}

const mergeCommitNotFound = (prNumber: number): OperationError => {
  return new OperationError(undefined, {
    operation: `find the merge commit of PR #${prNumber}`,
    remediation: `check 'gh pr view ${prNumber} --json mergeCommit,mergedAt'; dispatch was NOT attempted`,
  })
}

interface FindPriorProdDeployOptions {
  cwd: string
  landingPrNumber: number
  runs: WorkflowRun[]
  mergedAt: string
  mergeCommitOid: string
}

/**
 * The newest prod (or unmarked) dispatch run whose commit contains the landing PR's merge commit.
 * Ancestry is the match, so a run dispatched from a commit without the release never counts and
 * one dispatched after `main` moved on still does; `mergedAt` is only a cheap pre-filter.
 *
 * Expects `origin/main` freshly fetched. Fails closed: an unresolvable candidate refuses even when
 * an older run would match, since that is what a force-pushed `main` looks like.
 */
export const findPriorProdDeploy = async ({
  cwd,
  landingPrNumber,
  runs,
  mergedAt,
  mergeCommitOid,
}: FindPriorProdDeployOptions): Promise<WorkflowRun | null> => {
  // Checked first: `hasAncestorCommit` on a missing sha throws a generic "both refs must exist".
  if ((await revParseVerify(cwd, mergeCommitOid)) === null) throw mergeCommitNotFound(landingPrNumber)

  const mergedAtMs = Date.parse(mergedAt)

  const candidates = runs
    .filter((run) => {
      return classifyDeployRunEnv(run.displayTitle) !== 'other' && Date.parse(run.createdAt) >= mergedAtMs
    })
    .toSorted((a, b) => {
      return Date.parse(b.createdAt) - Date.parse(a.createdAt)
    })

  logger.debug({ candidates }, `${DEPLOY_WORKFLOW} runs considered for PR #${landingPrNumber}`)

  for (const run of candidates) {
    if ((await revParseVerify(cwd, run.headSha)) === null) {
      throw new OperationError(undefined, {
        operation: `deliver: resolve the commit ${run.headSha.slice(0, 8)} of ${DEPLOY_WORKFLOW} run #${run.databaseId}`,
        remediation: `the run's commit is not on origin/main (force-pushed?); check ${run.url} and whether prod already has this release; dispatch was NOT attempted`,
      })
    }

    if (await hasAncestorCommit(cwd, mergeCommitOid, run.headSha)) return run
  }

  return null
}

const reusePriorRun = (run: WorkflowRun, resumeCommand: string): DeployRun => {
  const conclusion = run.conclusion || null

  if (classifyRunOutcome(run) === 'failed') {
    throw new OperationError(undefined, {
      operation: `deliver: prod deploy run #${run.databaseId} ended ${conclusion ?? run.status}`,
      remediation: `re-run it (gh run rerun ${run.databaseId} --failed) or dispatch anew (${DISPATCH_COMMAND}), then resume: ${resumeCommand}`,
    })
  }

  if (classifyDeployRunEnv(run.displayTitle) === 'unknown') {
    logger.warn(
      `⚠ deploy-all run #${run.databaseId} has no [env] marker in its title; treated as this delivery's prod deploy.`,
    )
  }

  logger.info(
    `✓ Prod deploy already dispatched for this delivery: run #${run.databaseId} attempt ${run.attempt} (${run.status}/${conclusion ?? '-'}) ${run.url} — not dispatching again`,
  )

  return { id: run.databaseId, url: run.url, reused: true, conclusion }
}

interface DispatchProdDeployOnceOptions {
  cwd: string
  /** The PR whose merge put this release on `main`: the release PR, or the RC PR for a regular release in flow `dev`. */
  landingPrNumber: number
  resumeCommand: string
}

/**
 * Dispatch the prod deploy unless a prior run already deploys this release, so a resumed delivery
 * never deploys prod twice. Every doubt (gh failure, unknown merge commit, unresolvable run) throws
 * before dispatching.
 */
export const dispatchProdDeployOnce = async ({
  cwd,
  landingPrNumber,
  resumeCommand,
}: DispatchProdDeployOnceOptions): Promise<DeployRun> => {
  const { mergedAt, mergeCommitOid } = await fetchPRMergeInfo(landingPrNumber)

  if (mergedAt === null || mergeCommitOid === null) throw mergeCommitNotFound(landingPrNumber)

  await fetchOriginBranches(cwd, ['main'])

  const runs = await listDispatchRuns(DEPLOY_WORKFLOW, 'main')
  const prior = await findPriorProdDeploy({ cwd, landingPrNumber, runs, mergedAt, mergeCommitOid })

  if (prior) return reusePriorRun(prior, resumeCommand)

  try {
    await dispatchWorkflow({
      workflow: DEPLOY_WORKFLOW,
      ref: 'main',
      inputs: [['environment', 'prod']],
      cwd,
      quiet: false,
    })
  } catch (error: unknown) {
    throw new OperationError(error, {
      operation: 'dispatch deploy-all workflow on main',
      remediation: `check 'gh workflow list' and that you have permission to dispatch ${DEPLOY_WORKFLOW}`,
    })
  }

  return { id: null, url: null, reused: false, conclusion: null }
}
