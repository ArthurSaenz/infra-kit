import fs from 'node:fs/promises'
import path from 'node:path'
import { $ } from 'zx'

import { resolutionWorktreePath, revParseVerify } from 'src/integrations/git'
import type { ResolutionRecord } from 'src/lib/merge-dev-records'
import { readRecord, recordPath, writeRecord } from 'src/lib/merge-dev-records'

import packageJson from '../../../../package.json' with { type: 'json' }
import { failureText } from '../failure-text'
import { LOCKFILE } from '../lockfile-merge'
import { mergeMessage } from '../merge-run'
import { registerRunCleanup } from '../run-cleanup'
import { matchesCheckConfig } from './edit-scope'
import { ignoredPaths, rererePreResolvedPaths, unmergedPaths, writeTree } from './git-probes'
import { git, nulFields, revParseQuiet } from './git-text'
import { discardResolution, toResolution, touchesLockfileOnly } from './record-logic'
import type { HandOffKind, Resolution, ResolutionState } from './types'

export interface HandOffOutcome {
  resolution?: Resolution
  /** Why no resolution worktree was created, or `resolution-exists`. */
  reason?: string
}

/**
 * Leave each conflicted branch, and each clean merge that failed verify, mid-merge in its own
 * detached worktree for someone to resolve, and record what `--continue` needs to check that
 * resolution. Git only: no pnpm, no network.
 *
 * `devSha` is the dev commit the plan saw, so the hand-off reproduces exactly the merge the
 * operator approved even if dev moved since.
 */
export const handOffBranches = async (args: {
  cwd: string
  conflicted: string[]
  verifyFailed: string[]
  devSha: string
  /** `origin/<integration branch>` the run merged — names the merge in the hand-off's message. */
  integrationRef: string
  /** The verify the `verifyFailed` branches failed. */
  verify?: string
}): Promise<Map<string, HandOffOutcome>> => {
  const { cwd, conflicted, verifyFailed, devSha, integrationRef, verify } = args
  const outcomes = new Map<string, HandOffOutcome>()

  for (const branch of conflicted) {
    outcomes.set(branch, await handOffOne(cwd, branch, devSha, integrationRef, 'conflict'))
  }

  for (const branch of verifyFailed) {
    outcomes.set(branch, await handOffOne(cwd, branch, devSha, integrationRef, 'verify-failed', verify))
  }

  return outcomes
}

/**
 * What a resolver may edit: the conflicts, and every path either side changed since their merge base —
 * a merge can break a file it merged cleanly. Never the lockfile, nor check configuration outside a
 * conflict.
 */
const pathsEitherSideChanged = async (
  cwd: string,
  baseSha: string,
  devSha: string,
  conflictPaths: string[],
): Promise<Pick<ResolutionRecord, 'editablePaths' | 'lockfileBothSides'>> => {
  const changedSince = async (from: string, to: string): Promise<string[]> => {
    return nulFields(await git(cwd, ['diff', '--name-only', '-z', '--no-renames', `${from}...${to}`]))
  }

  const devSide = await changedSince(baseSha, devSha)
  const releaseSide = await changedSince(devSha, baseSha)

  const conflicted = new Set(conflictPaths)

  const editable = [...new Set([...conflictPaths, ...devSide, ...releaseSide])].filter((file) => {
    return file !== LOCKFILE && (conflicted.has(file) || !matchesCheckConfig(file))
  })

  return {
    editablePaths: editable.sort(),
    lockfileBothSides: devSide.includes(LOCKFILE) && releaseSide.includes(LOCKFILE),
  }
}

/** What a hand-off records beyond the shared fields, or why the merge no longer fits its kind. */
const describeHandOff = async (
  worktreePath: string,
  kind: HandOffKind,
  baseSha: string,
  devSha: string,
): Promise<
  | { reason: string }
  | Pick<
      ResolutionRecord,
      'conflictPaths' | 'editablePaths' | 'lockfileBothSides' | 'autoMergeTree' | 'rererePreResolved' | 'lockfileOnly'
    >
> => {
  const unmerged = await unmergedPaths(worktreePath)

  if (kind === 'verify-failed') {
    if (unmerged.length > 0) return { reason: 'the merge now conflicts — re-run release merge-dev' }

    // "Already up to date" (a teammate merged dev meanwhile) and `merge.ff=only` both exit without
    // leaving a merge in progress, which every later `--continue` would read as parents-mismatch.
    const head = await revParseQuiet(worktreePath, 'HEAD')
    const mergeHead = await revParseQuiet(worktreePath, 'MERGE_HEAD')

    if (head !== baseSha || mergeHead !== devSha) {
      return { reason: 'the merge no longer reproduces (already up to date?) — re-run release merge-dev' }
    }

    return {
      conflictPaths: [],
      ...(await pathsEitherSideChanged(worktreePath, baseSha, devSha, [])),
      // git writes no AUTO_MERGE for a clean merge; the index already is that merge.
      autoMergeTree: await writeTree(worktreePath),
      rererePreResolved: [],
      lockfileOnly: false,
    }
  }

  if (unmerged.length === 0) return { reason: 'the merge no longer conflicts — re-run release merge-dev' }

  const autoMergeTree = await revParseQuiet(worktreePath, 'AUTO_MERGE')

  if (!autoMergeTree) {
    const version = (await git(worktreePath, ['--version'])).trim()

    return { reason: `git-too-old: the scope check needs AUTO_MERGE, written by git ≥ 2.42 (found ${version})` }
  }

  return {
    conflictPaths: unmerged,
    ...(await pathsEitherSideChanged(worktreePath, baseSha, devSha, unmerged)),
    autoMergeTree,
    rererePreResolved: await rererePreResolvedPaths(worktreePath, unmerged),
    lockfileOnly: touchesLockfileOnly(unmerged),
  }
}

const HAND_OFF_STATE: Record<HandOffKind, ResolutionState> = {
  conflict: 'needs-agent',
  'verify-failed': 'verify-failed',
}

const handOffOne = async (
  cwd: string,
  branch: string,
  devSha: string,
  integrationRef: string,
  kind: HandOffKind,
  verify?: string,
): Promise<HandOffOutcome> => {
  const statePath = await recordPath(cwd, branch)
  let existing: ResolutionRecord | null

  try {
    existing = await readRecord(statePath)
  } catch (error) {
    // This branch's row only: the clean branches are already pushed, and the report must say so.
    return { reason: (error as Error).message }
  }

  if (existing) {
    return {
      resolution: toResolution(existing, 'exists', statePath),
      reason: `resolution-exists: ${existing.worktreePath} — finish it with --continue or drop it with --abort`,
    }
  }

  const baseSha = await revParseVerify(cwd, `origin/${branch}`)

  if (!baseSha) return { reason: `origin/${branch} does not exist on origin` }

  const worktreePath = resolutionWorktreePath(cwd, branch)

  let hasOwnWorktree = false

  // Only what this run created. A path that already exists is another run's hand-off in the making, or
  // one whose state is lost: both can hold someone's edits.
  const discard = async (): Promise<void> => {
    if (hasOwnWorktree) await discardResolution(cwd, branch, worktreePath)
  }

  // Covers only the window in which the hand-off is half-built; a finished one is meant to outlive the run.
  const unregister = registerRunCleanup(discard)

  try {
    await git(cwd, ['worktree', 'prune'])
    await fs.mkdir(path.dirname(worktreePath), { recursive: true })
    // Claims the path: it fails when anything is there, and git accepts an empty directory. Claimed
    // before the checkout, which can take long enough for the run to be killed in the middle of it.
    await fs.mkdir(worktreePath)
    hasOwnWorktree = true
    await git(cwd, ['worktree', 'add', '--detach', worktreePath, baseSha])

    const message = mergeMessage(integrationRef, branch)

    // `--no-commit`: if the conflict no longer reproduces, nothing may be committed here without review.
    await $({
      cwd: worktreePath,
      quiet: true,
    })`git merge --no-commit ${devSha} -m ${message}`.catch(() => {
      return undefined
    })

    const described = await describeHandOff(worktreePath, kind, baseSha, devSha)

    if ('reason' in described) {
      await discard()

      return described
    }

    const record: ResolutionRecord = {
      branch,
      worktreePath,
      baseSha,
      devSha,
      ...described,
      ...(kind === 'verify-failed' && verify ? { handOffVerify: verify } : {}),
      ignoredAtHandoff: await ignoredPaths(worktreePath),
      cliVersion: packageJson.version,
      createdAt: new Date().toISOString(),
    }

    await writeRecord(cwd, record)

    return { resolution: toResolution(record, record.lockfileOnly ? 'lockfile-only' : HAND_OFF_STATE[kind], statePath) }
  } catch (error) {
    await discard()

    return {
      reason: hasOwnWorktree
        ? failureText(error)
        : `${failureText(error)} — left as it is: another run may be creating this hand-off; if none is, look into ${worktreePath} before removing it`,
    }
  } finally {
    unregister()
  }
}
