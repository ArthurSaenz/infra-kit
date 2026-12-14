/* eslint-disable sonarjs/cognitive-complexity -- known debt: one handler still orchestrates the release and feature flows */
import confirm from '@inquirer/confirm'
import path from 'node:path'
import { z } from 'zod'
import { $ } from 'zx'

import { getReleasePRsWithInfo } from 'src/integrations/gh'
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
import { commandEcho, confirmOrExit } from 'src/lib/command-echo'
import { WORKTREES_DIR_SUFFIX, WORKTREE_SUBDIRS } from 'src/lib/constants'
import { matchesCommandDeclined } from 'src/lib/errors/command-declined-error'
import { matchesPromptCancellation } from 'src/lib/errors/is-prompt-cancellation'
import { OperationError } from 'src/lib/errors/operation-error'
import { StructuredRefusalError } from 'src/lib/errors/structured-refusal-error'
import { assertManagementContext } from 'src/lib/git-guard'
import { getCurrentWorktrees, getMainRepoRoot, getProjectRoot } from 'src/lib/git-utils'
import { getInfraKitConfig } from 'src/lib/infra-kit-config'
import type { InfraKitConfig } from 'src/lib/infra-kit-config'
import { logger } from 'src/lib/logger'
import { withEscape } from 'src/lib/prompts/escapable-context'
import { refuseMissingArguments } from 'src/lib/prompts/refuse-missing-arguments'
import { pickReleaseBranches } from 'src/lib/prompts/release-picker'
import { formatBranchName, matchesReleaseBranch, parseReleaseRef } from 'src/lib/release-id'
import { formatBranchPickerItems, getJiraDescriptions, releaseBranchLabels } from 'src/lib/release-utils'
import type { ReleaseType } from 'src/lib/release-utils'
import { defineMcpTool, textContent } from 'src/types'
import type { RequiredConfirmedOptionArg } from 'src/types'

import {
  FEATURE_BRANCH_SOURCES,
  addFeatureWorktree,
  createFeatureBranchForm,
  describeFeaturePlan,
  featureNamesForEcho,
  featurePickerLabel,
  listOpenableFeatureBranches,
  planFeatureWorktrees,
  promptWorktreeKind,
} from './feature-worktrees'
import type { FeatureWorktreePlan, WorktreeKind } from './feature-worktrees'

// Constants
const OPERATION = 'create worktrees'

// The two optional follow-ups below declare `whenHeadless: { value: false }`, and that value is not
// a convenience — it is what `githubDesktop`/`orca`'s own `.describe()` text already promises:
// "interactive prompt (CLI) / false (MCP, no TTY)". It was documented and never implemented. With
// neither the flag nor the config key set, a headless call fell through to a real `@inquirer/confirm`,
// which writes to `process.stdout` — under `--json` the one document a machine is parsing — corrupting
// the stream rather than hanging. This command is ungated (`requiresHumanConfirm` is unset), so one
// call carrying `versions` or `all` reached both prompts: the happy path was the defect path.
//
// `{ value: false }` rather than `withEscape`'s `'refuse'` default, and the difference is the whole
// reason the policy is declared per site. Refusing here would be right-outcome-by-accident at best:
// it keeps the bytes out of the stream, but turns a documented harmless default into a hard failure
// and makes the command unusable under `--agent` unless a caller passes both booleans explicitly.
//
// The guard lives in `withEscape` keyed on `hasAgentMode()`, never `process.stdin.isTTY`: the agent
// signal is declared (`--agent`/env), and an isTTY key would misfire on the zsh wrappers' `$(…)`
// captures. And never on `confirmedCommand`, which carries the CLI's `--yes` (`entry/program/register/worktrees.ts`): keying
// on that would stop `worktrees add --yes` prompting on a terminal, breaking the documented order for
// a human in order to fix it for an agent.
//
// ORDER (load-bearing, docs/orca-migration-plan.md §2.4): both follow-ups resolve BEFORE the confirm,
// and — only when Orca resolves true — so do `probeOrca` and `findOrcaRepo`. The confirm preview must
// be able to say "will register <repo> in Orca", and an explicit `--orca` against an Orca that cannot
// honour it must refuse before any git call. When Orca resolves false no `orca` process is spawned.

interface WorktreeManagementArgs extends RequiredConfirmedOptionArg {
  all?: boolean
  versions?: string
  /**
   * Comma-separated names of EXISTING feature branches (`checkout-v2` or `feature/checkout-v2`, any
   * case); `''` = the feature kind with no names, which lists the branches that can be opened.
   */
  feature?: string
  /** Retired: refused with `base_moved`; a base applies only when `feature create` cuts a branch. */
  base?: string
  githubDesktop?: boolean
  orca?: boolean
}

const ORCA_SKIP_REASONS = [
  'already_open',
  'orca_unreachable',
  'orca_absent',
  'orca_worktree_not_selectable',
  'orca_error',
] as const

type OrcaSkipReason = (typeof ORCA_SKIP_REASONS)[number]

interface OrcaOpenedEntry {
  branch: string
}

interface OrcaSkippedEntry {
  branch: string
  reason: OrcaSkipReason
  code?: string
}

interface OrcaHiddenEntry {
  branch: string
  path: string
  fix: string
}

interface OrcaOutcomes {
  orcaOpened: OrcaOpenedEntry[]
  orcaSkipped: OrcaSkippedEntry[]
  orcaHidden: OrcaHiddenEntry[]
}

const emptyOrcaOutcomes = (): OrcaOutcomes => {
  return { orcaOpened: [], orcaSkipped: [], orcaHidden: [] }
}

/**
 * What the pre-confirm Orca leg found. `probe !== 'ready'` with a config-derived ask is not a
 * failure: the worktrees are still created and every branch is reported as skipped.
 */
interface OrcaPreflight {
  probe: OrcaProbe
  registered: boolean
  visibility: OrcaRepoVisibility | undefined
}

/**
 * Create git worktrees: release worktrees for open release branches, or feature worktrees for
 * `feature/*` branches that already exist locally or on origin (`feature create` cuts new ones).
 */
export const worktreesAdd = async (options: WorktreeManagementArgs) => {
  const { confirmedCommand, githubDesktop, orca } = options

  refuseRetiredBase(options.base)

  // Branch-agnostic: `git worktree add` addresses branches by name and never
  // reads HEAD, so only the worktree + clean-tree legs apply.
  await assertManagementContext({ operation: OPERATION })

  assertOneWorktreeKind(options)

  try {
    const projectRoot = await getProjectRoot()

    const worktreeDir = `${projectRoot}${WORKTREES_DIR_SUFFIX}`

    await ensureWorktreeDirectory(`${worktreeDir}/${WORKTREE_SUBDIRS.release}`)
    await ensureWorktreeDirectory(`${worktreeDir}/${WORKTREE_SUBDIRS.feature}`)

    const kind = await resolveWorktreeKind(options)
    const selection = kind === 'feature' ? await selectFeatureTargets(options) : await selectReleaseTargets(options)

    if (selection === null) {
      logger.info(
        kind === 'feature'
          ? 'ℹ️ No feature branches to open — create one with `infra-kit feature create <name>`'
          : 'ℹ️ No open release branches found',
      )

      commandEcho.print()

      const empty = { kind, createdWorktrees: [], count: 0, failedWorktrees: [], features: [], ...emptyOrcaOutcomes() }

      return {
        content: textContent(JSON.stringify(empty, null, 2)),
        structuredContent: empty,
      }
    }

    const config = await getInfraKitConfig()

    const openInGithubDesktop = await resolveGithubDesktopFollowUp(githubDesktop, config)
    const openInOrca = await resolveOrcaFollowUp(orca, config)

    const mainRepoRoot = await getMainRepoRoot(projectRoot)
    const repoName = path.basename(mainRepoRoot)

    const orcaPreflight = openInOrca ? await preflightOrca({ explicit: orca !== undefined, mainRepoRoot }) : null

    // Ask for confirmation
    await confirmOrExit(confirmedCommand, buildConfirmMessage(orcaPreflight, repoName, selection.previewLines))

    // Track --yes flag if confirmation was interactive (user confirmed)
    if (!confirmedCommand) {
      commandEcho.addOption('--yes', true)
    }

    // After the confirm (the preview named it) and before `git worktree add` (so the fresh-worktree
    // poll always sees a registered repo).
    const registration = orcaPreflight ? await registerOrcaRepo(orcaPreflight, mainRepoRoot) : null

    const { created: createdWorktrees, failed: failedWorktrees } = await createWorktrees(selection.targets, worktreeDir)

    logResults(createdWorktrees)

    if (openInGithubDesktop) {
      for (const branch of createdWorktrees) {
        await $`github ${worktreeDir}/${branch}`
        await $`sleep 5`
      }
    }

    const orcaOutcomes = registration
      ? await openCreatedWorktreesInOrca({
          registration,
          createdWorktrees,
          worktreeDir,
          mainRepoRoot,
          repoName,
        })
      : emptyOrcaOutcomes()

    logOrcaOutcomes(orcaOutcomes)

    commandEcho.print()

    const structuredContent = {
      kind,
      createdWorktrees,
      count: createdWorktrees.length,
      failedWorktrees,
      features: selection.features.filter((plan) => {
        return createdWorktrees.includes(plan.branch)
      }),
      ...orcaOutcomes,
    }

    return {
      content: textContent(JSON.stringify(structuredContent, null, 2)),
      structuredContent,
    }
  } catch (error) {
    // A cancelled prompt (Ctrl-C / Esc) or a declined confirm is a user back-out, not a failure: let it
    // reach the top-level boundary untouched so it exits cleanly, instead of being
    // logged as an error with a misleading "branches already exist" remediation.
    if (matchesPromptCancellation(error) || matchesCommandDeclined(error)) throw error

    // A refusal with a payload (the confirm site's `confirmation_required`, the explicit-`--orca`
    // refusals) must reach the boundary intact: rewrapped, its `structuredContent` and exit code
    // would be lost under a remediation about branches that already exist. Only this class passes;
    // every other wrap is unchanged.
    if (error instanceof StructuredRefusalError) throw error

    // `debug`, not `error`: this rethrows as an OperationError, and `entry/cli.ts` logs any
    // uncaught error at ERROR and exits 1 — so logging here too printed one fault as two red
    // lines. Kept (demoted, not deleted) because the wrapped message renders only the operation
    // and remediation; the cause's stack survives here and is reachable with `--debug`.
    logger.debug({ err: error }, 'Error managing worktrees')

    throw new OperationError(error, {
      operation: OPERATION,
      // An inner OperationError already knows the fix; this hint is the guess.
      remediation:
        (error instanceof OperationError && error.remediation) ||
        "verify branches don't already exist as worktrees: 'git worktree list'",
    })
  }
}

/** A branch to check out plus the `git worktree add` form that creates it at a given path. */
interface WorktreeTarget {
  branch: string
  add: (worktreePath: string) => Promise<unknown>
}

interface WorktreeSelection {
  targets: WorktreeTarget[]
  features: FeatureWorktreePlan[]
  /** Extra confirm-preview lines: what each feature branch starts from. */
  previewLines: string[]
}

/** Hard cut: `worktrees add` no longer cuts branches, so a base has nothing to apply to. */
const refuseRetiredBase = (base: string | undefined): void => {
  if (base === undefined) return

  throw new StructuredRefusalError({ status: 'refused', reason: 'base_moved', agentMode: agentMode.source }, 2, {
    operation: OPERATION,
    remediation: 'cut the branch with `infra-kit feature create <name> --base <b>`, then open it with --feature',
    stderrExcerpt: '--base moved to feature create; worktrees add opens existing branches only',
  })
}

const assertOneWorktreeKind = (options: WorktreeManagementArgs): void => {
  const release = options.all || options.versions !== undefined

  if (release && options.feature !== undefined) {
    throw new OperationError(undefined, {
      operation: OPERATION,
      remediation: 'pass either --versions/--all (release worktrees) or --feature (feature worktrees)',
      stderrExcerpt: '--feature cannot be combined with --versions/--all',
    })
  }
}

const resolveWorktreeKind = async (options: WorktreeManagementArgs): Promise<WorktreeKind> => {
  if (options.feature !== undefined) return 'feature'
  if (options.all || options.versions !== undefined) return 'release'

  commandEcho.setInteractive()

  return promptWorktreeKind()
}

/** `null` when there is no open release branch to offer. */
const selectReleaseTargets = async (options: WorktreeManagementArgs): Promise<WorktreeSelection | null> => {
  const { all, versions } = options
  const currentWorktrees = await getCurrentWorktrees('release')

  let selectedReleaseBranches: string[] = []

  if (versions) {
    selectedReleaseBranches = versions.split(',').map((v) => {
      return formatBranchName(parseReleaseRef(v.trim()))
    })
  } else {
    const releasePRsInfo = await getReleasePRsWithInfo()

    const releasePRsList = releasePRsInfo.map((pr) => {
      return pr.branch
    })

    if (releasePRsList.length === 0) return null

    if (all) {
      selectedReleaseBranches = releasePRsList
    } else {
      commandEcho.setInteractive()

      const releaseTypes = new Map<string, ReleaseType>(
        releasePRsInfo.map((pr) => {
          return [pr.branch, pr.type]
        }),
      )

      const descriptions = await getJiraDescriptions()

      selectedReleaseBranches = await pickReleaseBranches(
        formatBranchPickerItems({ branches: releasePRsList, descriptions, types: releaseTypes }),
        { required: true },
      )
    }
  }

  // Track --all flag if all branches were selected (either via flag or interactively)
  if (all) {
    commandEcho.addOption('--all', true)
  } else {
    commandEcho.addOption('--versions', releaseBranchLabels(selectedReleaseBranches))
  }

  const { branchesToCreate } = categorizeWorktrees({ selectedReleaseBranches, currentWorktrees })

  const targets = branchesToCreate.map((branch) => {
    return {
      branch,
      add: (worktreePath: string) => {
        return $`git worktree add ${worktreePath} ${branch}`
      },
    }
  })

  return { targets, features: [], previewLines: [] }
}

/**
 * The names to open, from `--feature a,b`, or — for a bare `--feature` — from the openable list: a
 * picker on a TTY, `argument_required` with that list as `choices` for an agent. `null` when there is
 * nothing to open.
 */
const resolveFeatureNames = async (options: WorktreeManagementArgs): Promise<string[] | null> => {
  const names = (options.feature ?? '').split(',').filter((name) => {
    return name.trim() !== ''
  })

  if (names.length > 0) return names

  const rows = await listOpenableFeatureBranches()

  // Before the refusal: an empty list cannot become a form, and "nothing to open" is not an error.
  if (rows.length === 0) return null

  await refuseMissingArguments({
    provider: createFeatureBranchForm(rows),
    params: options,
    operation: OPERATION,
    argument: 'feature',
  })

  commandEcho.setInteractive()

  return pickReleaseBranches(
    rows.map((row) => {
      return { value: row.branch, label: featurePickerLabel(row), type: 'feature' }
    }),
    { required: true, argument: 'feature' },
  )
}

const selectFeatureTargets = async (options: WorktreeManagementArgs): Promise<WorktreeSelection | null> => {
  const names = await resolveFeatureNames(options)

  if (names === null) return null

  const plans = await planFeatureWorktrees(names)

  commandEcho.addOption(
    '--feature',
    featureNamesForEcho(
      plans.map((plan) => {
        return plan.branch
      }),
    ),
  )

  const currentWorktrees = await getCurrentWorktrees('feature')

  const toCreate = plans.filter((plan) => {
    if (!currentWorktrees.includes(plan.branch)) return true

    logger.info(`ℹ️ ${plan.branch} is already checked out in a worktree`)

    return false
  })

  const targets = toCreate.map((plan) => {
    return {
      branch: plan.branch,
      add: (worktreePath: string) => {
        return addFeatureWorktree(plan, worktreePath)
      },
    }
  })

  return { targets, features: toCreate, previewLines: toCreate.map(describeFeaturePlan) }
}

const resolveGithubDesktopFollowUp = async (flag: boolean | undefined, config: InfraKitConfig): Promise<boolean> => {
  const configured = config.worktrees?.openInGithubDesktop

  const open =
    flag ??
    configured ??
    (await withEscape(
      (context) => {
        return confirm({ message: 'Open created worktrees in GitHub Desktop?' }, context)
      },
      { whenHeadless: { value: false } },
    ))

  if (flag === undefined && configured === undefined) {
    commandEcho.setInteractive()
  }

  commandEcho.addOption(open ? '--github-desktop' : '--no-github-desktop', true)

  return open
}

const resolveOrcaFollowUp = async (flag: boolean | undefined, config: InfraKitConfig): Promise<boolean> => {
  const configured = config.worktrees?.openInOrca

  const open =
    flag ??
    configured ??
    (await withEscape(
      (context) => {
        return confirm({ message: 'Open created worktrees in Orca?', default: true }, context)
      },
      { whenHeadless: { value: false } },
    ))

  if (flag === undefined && configured === undefined) {
    commandEcho.setInteractive()
  }

  commandEcho.addOption(open ? '--orca' : '--no-orca', true)

  return open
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
const preflightOrca = async (args: PreflightOrcaArgs): Promise<OrcaPreflight> => {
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

const buildConfirmMessage = (preflight: OrcaPreflight | null, repoName: string, previewLines: string[]): string => {
  const lines = ['Are you sure you want to proceed with these worktree changes?', ...previewLines]

  if (preflight?.probe === 'ready' && !preflight.registered) {
    lines.push(
      `  • will register ${repoName} in Orca (orca repo add); its worktrees start hidden in Orca's sidebar until you choose Show`,
    )
  }

  return lines.join('\n')
}

/** The post-confirm state the open loop keys on: a skip reason for the whole batch, or the row visibility. */
type OrcaRegistration =
  | { kind: 'skip'; reason: OrcaSkipReason; code?: string }
  | { kind: 'ready'; visibility: OrcaRepoVisibility | undefined }

const registerOrcaRepo = async (preflight: OrcaPreflight, mainRepoRoot: string): Promise<OrcaRegistration> => {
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

/**
 * Open a Claude Code tab in every created worktree — no already-open check, because `createWorktrees` only returns
 * worktrees that did not exist a moment ago (a terminal Orca's own hooks might auto-start there is
 * additive). `--focus` only for a single target on a row the sidebar shows: on a hidden row it times
 * out (docs/orca-cli-findings.md, axis 1), so hidden repos open in the background and are reported
 * under `orcaHidden` with the UI steps.
 */
const openCreatedWorktreesInOrca = async (args: OpenCreatedWorktreesInOrcaArgs): Promise<OrcaOutcomes> => {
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
    const cwd = `${worktreeDir}/${branch}`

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

  return outcomes
}

const logOrcaOutcomes = (outcomes: OrcaOutcomes): void => {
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

/**
 * Ensure the worktree directory exists
 */
const ensureWorktreeDirectory = async (worktreeDir: string): Promise<void> => {
  await $`mkdir -p ${worktreeDir}`
}

interface CategorizeWorktreesArgs {
  selectedReleaseBranches: string[]
  currentWorktrees: string[]
}

/**
 * Categorize release worktrees into those that need to be created or removed
 */
const categorizeWorktrees = (args: CategorizeWorktreesArgs): { branchesToCreate: string[] } => {
  const { selectedReleaseBranches, currentWorktrees } = args

  const currentBranchNames = currentWorktrees.filter((branch) => {
    return matchesReleaseBranch(branch)
  })

  const branchesToCreate = selectedReleaseBranches.filter((branch) => {
    return !currentBranchNames.includes(branch)
  })

  return { branchesToCreate }
}

export interface FailedWorktree {
  branch: string
  /** `add`: no worktree was created. `install`: the worktree exists, its dependencies do not. */
  stage: 'add' | 'install'
  reason: string
}

/**
 * Create worktrees for the specified targets
 */
const createWorktrees = async (
  targets: WorktreeTarget[],
  worktreeDir: string,
): Promise<{ created: string[]; failed: FailedWorktree[] }> => {
  const outcomes = await Promise.all(
    targets.map(async (target): Promise<{ created: string } | { failed: FailedWorktree }> => {
      const worktreePath = `${worktreeDir}/${target.branch}`

      try {
        await target.add(worktreePath)
      } catch (error) {
        const err = new OperationError(error, {
          operation: `git worktree add for ${target.branch}`,
          remediation:
            'check the branch name and that the parent dir is writable; a branch created moments ago needs `git fetch origin` first',
        })

        logger.error({ error, msg: err.message })

        return { failed: { branch: target.branch, stage: 'add', reason: err.message } }
      }

      // Its own failure, not "worktree add failed": the worktree IS registered now, so a re-run skips
      // it as existing and would never install — the only path to a working tree is the command below.
      try {
        await $({ cwd: worktreePath })`pnpm install`
      } catch (error) {
        const err = new OperationError(error, {
          operation: `install dependencies in the new worktree for ${target.branch}`,
          remediation: `the worktree was created — run \`pnpm install\` in ${worktreePath}`,
        })

        logger.error({ error, msg: err.message })

        return { failed: { branch: target.branch, stage: 'install', reason: err.message } }
      }

      return { created: target.branch }
    }),
  )

  return {
    created: outcomes.flatMap((outcome) => {
      return 'created' in outcome ? [outcome.created] : []
    }),
    failed: outcomes.flatMap((outcome) => {
      return 'failed' in outcome ? [outcome.failed] : []
    }),
  }
}

/**
 * Log the results of worktree management
 */
const logResults = (created: string[]): void => {
  if (created.length > 0) {
    logger.info('✅ Created git worktrees:')
    for (const branch of created) {
      logger.info(branch)
    }
    logger.info('')
  } else {
    logger.info('ℹ️ No new git worktrees to create')
  }
}

// MCP Tool Registration
export const worktreesAddMcpTool = defineMcpTool({
  name: 'worktrees-add',
  description:
    'Create local git worktrees under the worktrees directory and run "pnpm install" in each: release worktrees for open release branches ("versions" / all=true), or feature worktrees ("feature") for feature/* branches that ALREADY exist locally or on origin, at <root>-worktrees/feature/<name>. It never creates a branch: a name with no branch refuses the whole run (feature_branch_missing, exit 2) and names the feature-create call for each; "feature": "" lists the openable branches as choices (argument_required). Mutates the local filesystem. When invoked via MCP, pass "versions" (comma-separated), all=true, or "feature" — the branch picker and "open in Cursor / GitHub Desktop / Orca" follow-up prompts are unreachable without a TTY, and the CLI confirmation is auto-skipped for MCP calls. With "orca" true each created worktree gets one Orca tab running a Claude Code session; the result reports orcaOpened, orcaSkipped (with a reason) and orcaHidden (a worktree Orca\'s sidebar hides, with the UI steps to reveal it). An unregistered repo is registered in Orca first (orca repo add).',
  inputSchema: {
    feature: z
      .string()
      .optional()
      .describe(
        'Comma-separated names of existing feature branches (e.g. "checkout-v2" or "feature/checkout-v2", matched case-insensitively); each is opened in a feature/<name> worktree. Pass an empty string to list openable branches. A name with no branch refuses the whole run. Cannot be combined with "versions" or "all".',
      ),
    base: z
      .string()
      .optional()
      .describe(
        'Retired: always refused with base_moved (exit 2). A base applies only when a branch is cut — pass it to feature-create instead.',
      ),
    all: z
      .boolean()
      .optional()
      .describe(
        'Add worktrees for every open release branch. Either "all" or "versions" must be provided for MCP calls (the interactive picker is unavailable without a TTY). Ignored if "versions" is provided.',
      ),
    versions: z
      .string()
      .optional()
      .describe(
        'Comma-separated release versions or names to target (e.g. "1.2.5, 1.2.6" or "checkout-redesign, 1.2.5"). Either "versions" or all=true must be provided for MCP calls. Overrides "all" when set.',
      ),
    githubDesktop: z
      .boolean()
      .optional()
      .describe(
        'Open each created worktree in GitHub Desktop. Resolution order: this flag → "worktrees.openInGithubDesktop" from infra-kit config → interactive prompt (CLI) / false (MCP, no TTY).',
      ),
    orca: z
      .boolean()
      .optional()
      .describe(
        'Open each created worktree in Orca: one tab per worktree, running a Claude Code session. Resolution order: this flag → "worktrees.openInOrca" from infra-kit config → interactive prompt (CLI, default yes) / false (MCP, no TTY). Passed explicitly, an Orca that is absent or not running is refused before any worktree is created (orca_absent / orca_unreachable); resolved from config it degrades to orcaSkipped with that reason.',
      ),
  },
  outputSchema: {
    kind: z.enum(['release', 'feature']).describe('Which kind of worktree the run created'),
    features: z
      .array(
        z.object({
          branch: z.string(),
          base: z.string().describe("The existing branch's upstream ref, or '' when it has none"),
          source: z
            .enum(FEATURE_BRANCH_SOURCES)
            .describe("'local' or 'remote'; 'new' is kept in the enum for schema stability and is not emitted"),
        }),
      )
      .describe('Created feature worktrees, each an existing branch checked out as-is'),
    createdWorktrees: z.array(z.string()).describe('List of created git worktree branches'),
    count: z.number().describe('Number of git worktrees created'),
    failedWorktrees: z
      .array(z.object({ branch: z.string(), stage: z.enum(['add', 'install']), reason: z.string() }))
      .describe(
        'Targets that did not end as a usable worktree: stage "add" = nothing was created; "install" = the worktree exists but `pnpm install` failed in it (reason names the path to run it in)',
      ),
    orcaOpened: z
      .array(
        z.object({
          branch: z.string(),
        }),
      )
      .describe('Created worktrees that got an Orca Claude Code tab on a row the sidebar shows'),
    orcaSkipped: z
      .array(
        z.object({
          branch: z.string(),
          reason: z.enum(ORCA_SKIP_REASONS),
          code: z.string().optional(),
        }),
      )
      .describe(
        'Created worktrees NOT opened in Orca and why: orca_absent / orca_unreachable (config-derived ask, Orca down), orca_worktree_not_selectable (Orca had not scanned the fresh worktree yet), orca_error (code carries the Orca error code)',
      ),
    orcaHidden: z
      .array(
        z.object({
          branch: z.string(),
          path: z.string(),
          fix: z.string(),
        }),
      )
      .describe(
        'Created worktrees whose Orca terminals opened on a row the sidebar HIDES (the repo hides external worktrees); fix names the in-app steps to reveal it',
      ),
  },
  handler: worktreesAdd,
})
