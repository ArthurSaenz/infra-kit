import {
  OrcaError,
  addOrcaRepo,
  buildOrcaTerminalTitle,
  createOrcaOpenPoll,
  findOrcaRepo,
  hasOrcaWorktreeListing,
  openOrcaWorktreeTerminal,
  probeOrca,
} from 'src/integrations/orca'
import type { OrcaProbe, OrcaRepoVisibility } from 'src/integrations/orca'
import { agentMode } from 'src/lib/agent-mode'
import { StructuredRefusalError } from 'src/lib/errors/structured-refusal-error'
import { logger } from 'src/lib/logger'

import { OPERATION } from './operation'

export const ORCA_SKIP_REASONS = [
  'already_open',
  'orca_unreachable',
  'orca_absent',
  'orca_worktree_not_selectable',
  'orca_error',
] as const

type OrcaSkipReason = (typeof ORCA_SKIP_REASONS)[number]

export interface OrcaOpenedEntry {
  branch: string
}

export interface OrcaSkippedEntry {
  branch: string
  reason: OrcaSkipReason
  code?: string
}

export interface OrcaHiddenEntry {
  branch: string
  path: string
  fix: string
}

interface OrcaOutcomes {
  orcaOpened: OrcaOpenedEntry[]
  orcaSkipped: OrcaSkippedEntry[]
  orcaHidden: OrcaHiddenEntry[]
}

export const emptyOrcaOutcomes = (): OrcaOutcomes => {
  return { orcaOpened: [], orcaSkipped: [], orcaHidden: [] }
}

/**
 * What the pre-confirm Orca leg found. `probe !== 'ready'` with a config-derived ask is not a
 * failure: the worktrees are still created and every branch is reported as skipped.
 */
export interface OrcaPreflight {
  probe: OrcaProbe
  registered: boolean
  visibility: OrcaRepoVisibility | undefined
}

const describeProbe = (
  probe: Exclude<OrcaProbe, 'ready'>,
): { reason: 'orca_absent' | 'orca_unreachable'; text: string } => {
  return probe === 'absent'
    ? { reason: 'orca_absent', text: 'the orca CLI is not installed (Orca → Settings → Experimental → CLI)' }
    : { reason: 'orca_unreachable', text: 'Orca is not running' }
}

interface PreflightOrcaArgs {
  /** `--orca` was passed, as opposed to resolved from config or the prompt. */
  explicit: boolean
  mainRepoRoot: string
}

/**
 * Refuse only what the operator explicitly asked for; degrade what config merely enabled
 * (docs/orca-migration-plan.md §1, principle 5). A pre-mutation refusal here would otherwise make
 * the GUI's state a precondition for creating git worktrees on every agent run with a layer-2
 * `openInOrca: true`.
 */
export const preflightOrca = async (args: PreflightOrcaArgs): Promise<OrcaPreflight> => {
  const { explicit, mainRepoRoot } = args
  const probe = await probeOrca()

  if (probe !== 'ready') {
    const { reason, text } = describeProbe(probe)

    if (explicit) {
      logger.warn({ operation: OPERATION }, `⛔ --orca was passed but ${text}`)

      throw new StructuredRefusalError({ status: 'refused', reason, agentMode: agentMode.source }, 2, {
        operation: OPERATION,
        remediation:
          probe === 'absent'
            ? 'install Orca (brew install --cask stablyai/orca/orca) and register its CLI from Settings → Experimental → CLI, or re-run with --no-orca'
            : 'open Orca (`orca open`) and re-run, or re-run with --no-orca',
        stderrExcerpt: `--orca was passed but ${text}; no worktree was created`,
      })
    }

    logger.warn(`⚠️ ${text} — worktrees will be created but not opened in Orca`)

    return { probe, registered: false, visibility: undefined }
  }

  const repo = await findOrcaRepo(mainRepoRoot)

  return { probe, registered: repo.registered, visibility: repo.visibility }
}

/** The post-confirm state the open loop keys on: a skip reason for the whole batch, or the row visibility. */
type OrcaRegistration =
  | { kind: 'skip'; reason: OrcaSkipReason; code?: string }
  | { kind: 'ready'; visibility: OrcaRepoVisibility | undefined }

export const registerOrcaRepo = async (preflight: OrcaPreflight, mainRepoRoot: string): Promise<OrcaRegistration> => {
  if (preflight.probe !== 'ready') {
    return { kind: 'skip', reason: describeProbe(preflight.probe).reason }
  }

  if (preflight.registered) {
    return { kind: 'ready', visibility: preflight.visibility }
  }

  try {
    const { visibility } = await addOrcaRepo(mainRepoRoot)

    return { kind: 'ready', visibility }
  } catch (error) {
    // A GUI registration failure never blocks git (the same rule as an unreachable Orca).
    logger.warn({ error }, '⚠️ orca repo add failed — worktrees will be created but not opened in Orca')

    return { kind: 'skip', reason: 'orca_error', code: error instanceof OrcaError ? error.code : undefined }
  }
}

interface OpenCreatedWorktreesInOrcaArgs {
  registration: OrcaRegistration
  createdWorktrees: string[]
  worktreeDir: string
  mainRepoRoot: string
  repoName: string
}

const hiddenRowFix = (repoName: string): string => {
  return `Orca → ${repoName} → "hidden worktrees" card → Show, or Settings → General → Workspace → external-worktree sources`
}

interface OpenOneInOrcaArgs {
  branch: string
  cwd: string
  mainRepoRoot: string
  repoName: string
  focus: boolean
  /** Shared by the batch: once its wait is exhausted, each remaining branch gets one attempt and no wait. */
  poll: ReturnType<typeof createOrcaOpenPoll>
}

/** Open one worktree's tab and record it under exactly one of `outcomes`' lists. Never throws. */
const openOneInOrca = async (args: OpenOneInOrcaArgs, outcomes: OrcaOutcomes): Promise<void> => {
  const { branch, cwd, mainRepoRoot, repoName, focus, poll } = args

  try {
    await openOrcaWorktreeTerminal({
      cwd,
      title: buildOrcaTerminalTitle({ branch }),
      focus,
      poll,
    })

    if (await hasOrcaWorktreeListing(mainRepoRoot, cwd)) {
      outcomes.orcaOpened.push({ branch })
    } else {
      outcomes.orcaHidden.push({ branch, path: cwd, fix: hiddenRowFix(repoName) })
    }
  } catch (error) {
    logger.warn({ error, branch }, `⚠️ Failed to open Orca terminals for ${branch}`)

    if (error instanceof OrcaError && error.code === 'orca_worktree_not_selectable') {
      outcomes.orcaSkipped.push({ branch, reason: 'orca_worktree_not_selectable' })
    } else {
      outcomes.orcaSkipped.push({
        branch,
        reason: 'orca_error',
        code: error instanceof OrcaError ? error.code : undefined,
      })
    }
  }
}

/**
 * Open a Claude Code tab in every created worktree — no already-open check, because `createWorktrees` only returns
 * worktrees that did not exist a moment ago (a terminal Orca's own hooks might auto-start there is
 * additive). `--focus` only for a single target on a row the sidebar shows: on a hidden row it times
 * out (docs/orca-cli-findings.md, axis 1), so hidden repos open in the background and are reported
 * under `orcaHidden` with the UI steps.
 */
export const openCreatedWorktreesInOrca = async (args: OpenCreatedWorktreesInOrcaArgs): Promise<OrcaOutcomes> => {
  const { registration, createdWorktrees, worktreeDir, mainRepoRoot, repoName } = args
  const outcomes = emptyOrcaOutcomes()

  if (registration.kind === 'skip') {
    for (const branch of createdWorktrees) {
      outcomes.orcaSkipped.push({ branch, reason: registration.reason, code: registration.code })
    }

    return outcomes
  }

  const focus = createdWorktrees.length === 1 && registration.visibility !== 'hide'
  const poll = createOrcaOpenPoll()

  for (const branch of createdWorktrees) {
    await openOneInOrca({ branch, cwd: `${worktreeDir}/${branch}`, mainRepoRoot, repoName, focus, poll }, outcomes)
  }

  return outcomes
}

export const logOrcaOutcomes = (outcomes: OrcaOutcomes): void => {
  for (const entry of outcomes.orcaOpened) {
    logger.info(`🪟 Opened ${entry.branch} in Orca`)
  }

  for (const entry of outcomes.orcaHidden) {
    logger.info(`🙈 ${entry.branch} opened in Orca but its row is hidden (${entry.path}) — ${entry.fix}`)
  }

  for (const entry of outcomes.orcaSkipped) {
    const code = entry.code ? ` (${entry.code})` : ''

    logger.info(`↩️ ${entry.branch} not opened in Orca: ${entry.reason}${code}`)
  }
}
