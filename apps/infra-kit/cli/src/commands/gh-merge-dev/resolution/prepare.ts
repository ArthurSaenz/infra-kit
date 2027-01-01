import fs from 'node:fs/promises'
import path from 'node:path'

import { listWorktrees, runGit } from 'src/integrations/git'
import type { ResolutionRecord } from 'src/lib/merge-dev-records'
import { writeRecord } from 'src/lib/merge-dev-records'

import { failureText } from '../failure-text'
import { LOCKFILE, mergeLockfile } from '../lockfile-merge'
import {
  commitParents,
  describeResolution,
  ignoredPaths,
  liesUnderNodeModules,
  lockfileIsCliOwned,
  markerPaths,
  scopeViolations,
  stageConflictPaths,
  unmergedPaths,
  worktreeSideChanges,
  writeTree,
} from './git-probes'
import { lines, revParseQuiet, succeeds } from './git-text'
import { lockfileRebuilt, markerBase, outOfScopeDetail, scopeOf } from './record-logic'
import type { Blocked, BlockedCode, ContinuePlanRow, VerifyResult } from './types'
import { runVerify, verifyCommand, withoutInstall } from './verify'

const hasRegisteredWorktree = async (cwd: string, worktreePath: string): Promise<boolean> => {
  const wanted = await fs.realpath(worktreePath).catch(() => {
    return null
  })

  if (!wanted) return false

  const entries = await listWorktrees(cwd)

  for (const entry of entries) {
    if (
      (await fs.realpath(entry.path).catch(() => {
        return entry.path
      })) === wanted
    ) {
      return true
    }
  }

  return false
}

const blockRow = (row: ContinuePlanRow, code: BlockedCode, detail: string, paths?: string[]): ContinuePlanRow => {
  return { ...row, blocked: { code, detail, ...(paths && paths.length > 0 ? { paths } : {}) } }
}

/**
 * Steps 1–8 of the `--continue` pipeline for one branch: load, stage, scope-check, conflict-check,
 * merge the lockfile, write the tree, verify, scope-check again. Never commits.
 */
export const prepareBranch = async (
  cwd: string,
  record: ResolutionRecord,
  extraVerify?: string,
): Promise<ContinuePlanRow> => {
  const wt = record.worktreePath

  const row: ContinuePlanRow = {
    branch: record.branch,
    worktreePath: wt,
    baseSha: record.baseSha,
    devSha: record.devSha,
    conflictPaths: record.conflictPaths,
    lockfileMerged: false,
    rerereFiles: record.rererePreResolved,
  }

  if (!(await hasRegisteredWorktree(cwd, wt))) {
    return blockRow(row, 'parents-mismatch', `the resolution worktree ${wt} is gone — run --abort, then start again`)
  }

  const head = await revParseQuiet(wt, 'HEAD')
  const mergeHead = await revParseQuiet(wt, 'MERGE_HEAD')

  // Without it, an untouched `verify-failed` hand-off would pass on the install check alone and push
  // the very merge that failed.
  const verify = extraVerify ?? withoutInstall(record.handOffVerify)

  if (head === record.baseSha && mergeHead === record.devSha) return prepareUncommitted(cwd, record, row, verify)

  return prepareCommitted(record, row, head, mergeHead)
}

/** The resume after a push-aborted or interrupted `--yes`: the approved tree is already committed. */
const prepareCommitted = async (
  record: ResolutionRecord,
  row: ContinuePlanRow,
  head: string | null,
  mergeHead: string | null,
): Promise<ContinuePlanRow> => {
  const wt = record.worktreePath

  if (head !== null && head === record.unapprovedCommit) {
    return blockRow(
      row,
      'tree-changed',
      `commit ${head} carries a tree a commit hook rewrote after approval — run --abort, then hand off again`,
    )
  }

  const parents = mergeHead ? [] : await commitParents(wt)
  const tree = mergeHead ? null : await revParseQuiet(wt, 'HEAD^{tree}')

  const isApprovedCommit =
    parents.length === 2 &&
    parents[0] === record.baseSha &&
    parents[1] === record.devSha &&
    tree !== null &&
    tree === record.previewedTree

  if (!isApprovedCommit || !head || !tree) {
    const found = mergeHead ? `HEAD ${head ?? 'none'} merging ${mergeHead}` : `HEAD ${head ?? 'none'}`

    return blockRow(
      row,
      'parents-mismatch',
      `expected HEAD ${record.baseSha} merging ${record.devSha}, or an approved merge commit of the two; found ${found}`,
    )
  }

  const violations = await scopeViolations(wt, record)

  if (violations.length > 0) {
    return blockRow(row, 'out-of-scope-edit', outOfScopeDetail(record), violations)
  }

  return {
    ...row,
    committed: true,
    mergeSha: head,
    treeSha: tree,
    lockfileMerged: lockfileRebuilt(record),
    ...(await describeResolution(wt, record)),
  }
}

/** The staged (stage-0) blob of `file`, or `null` when it is unmerged or absent. */
const stagedBlob = async (cwd: string, file: string): Promise<string | null> => {
  const entries = lines(await runGit(cwd, ['--literal-pathspecs', 'ls-files', '-s', '--', file]))
  const [mode, sha, stage] = entries.length === 1 ? (entries[0] ?? '').split(/\s+/) : []

  return mode && stage === '0' ? (sha ?? null) : null
}

/**
 * Step 5: rebuild the lockfile from dev, whatever the index holds, so only the CLI's own
 * deterministic merge can ever be committed. Skipped only for a tree that already passed verify.
 */
// A lockfile staged by anything else (an agent's `git add`, a hand edit) is replaced, and the run is
// blocked once so the replacement is previewed before anyone approves it. A rebuild identical to
// the staged lockfile is the CLI's own earlier rebuild, and passes. A rebuild that differs from the
// CLI's OWN earlier rebuild means pnpm resolved differently since — a registry publish between the
// preview and `--yes` — so it is the same block, naming that cause instead of blaming a foreign edit.
const rebuildLockfile = async (cwd: string, record: ResolutionRecord): Promise<Blocked | null> => {
  const wt = record.worktreePath
  const stagedBefore = await stagedBlob(wt, LOCKFILE)
  const previousRebuild = record.lockfileBlob

  // Where the lockfile did not conflict, git staged its own text merge of it: until the CLI's first rebuild, that
  // blob is the hand-off's, not a foreign edit.
  const isHandOffBlob =
    previousRebuild === undefined &&
    !record.conflictPaths.includes(LOCKFILE) &&
    stagedBefore === (await revParseQuiet(wt, `${record.autoMergeTree}:${LOCKFILE}`))

  const merged = await mergeLockfile(wt, record.devSha)

  if (!merged.ok) return { code: 'verify-failed', detail: merged.reason, paths: [LOCKFILE] }

  const rebuilt = await stagedBlob(wt, LOCKFILE)

  if (rebuilt !== null && rebuilt !== previousRebuild) {
    record.lockfileBlob = rebuilt
    await writeRecord(cwd, record)
  }

  if (stagedBefore !== null && stagedBefore !== rebuilt && !isHandOffBlob) {
    return stagedBefore === previousRebuild
      ? {
          code: 'tree-changed',
          detail: `rebuilding ${LOCKFILE} from dev resolved differently than the last preview (the registry moved) — preview again`,
          paths: [LOCKFILE],
        }
      : {
          code: 'out-of-scope-edit',
          detail: `${LOCKFILE} was staged by something other than the CLI; it has been rebuilt from dev — preview again`,
          paths: [LOCKFILE],
        }
  }

  const violations = await scopeViolations(wt, record)

  return violations.length > 0
    ? { code: 'out-of-scope-edit', detail: 'merging the lockfile changed other paths', paths: violations }
    : null
}

/** The index is the tree that passed verify, and its lockfile is the CLI's own last rebuild. */
// A registry publish between the preview and `--yes` makes a new rebuild differ, although nothing in
// the approved tree changed: rebuilding here refused that tree and cost another preview each time.
const hasVerifiedRebuild = async (wt: string, record: ResolutionRecord): Promise<boolean> => {
  if (record.lockfileBlob === undefined || !record.verified) return false
  if ((await stagedBlob(wt, LOCKFILE)) !== record.lockfileBlob) return false
  // Changed on disk since: the rebuild is what puts it back.
  if ((await worktreeSideChanges(wt)).includes(LOCKFILE)) return false

  return (await writeTree(wt)) === record.verified.treeSha
}

/** Put back git's own merge of a lockfile the CLI does not rebuild; `false` when there was none. */
// Not left to the resolver, who may not run a mutating git command and cannot retype a lockfile: a
// stray `pnpm install` would block every preview after it.
const restoreLockfile = async (wt: string, record: ResolutionRecord): Promise<boolean> => {
  return succeeds(runGit(wt, ['restore', `--source=${record.autoMergeTree}`, '--staged', '--worktree', '--', LOCKFILE]))
}

/** Steps 2–5: stage the resolver's edits and prove the index is resolved, in scope and marker-free. */
const resolveIndex = async (cwd: string, record: ResolutionRecord): Promise<Blocked | null> => {
  const wt = record.worktreePath

  // The scope can span hundreds of paths; staging only the ones touched keeps `git add` short.
  const editable = new Set(scopeOf(record))

  const touched = (await worktreeSideChanges(wt)).filter((file) => {
    return editable.has(file)
  })

  const toStage = [...new Set([...record.conflictPaths, ...touched])]

  await stageConflictPaths(
    wt,
    toStage.filter((file) => {
      return file !== LOCKFILE
    }),
  )

  const violations = await scopeViolations(wt, record)

  if (violations.length > 0) {
    const restored = violations.includes(LOCKFILE) && (await restoreLockfile(wt, record))
    const detail = outOfScopeDetail(record) + (restored ? `; ${LOCKFILE} has been put back — preview again` : '')

    return { code: 'out-of-scope-edit', detail, paths: violations }
  }

  const stillUnmerged = (await unmergedPaths(wt)).filter((file) => {
    return file !== LOCKFILE
  })

  if (stillUnmerged.length > 0) {
    return { code: 'unmerged-paths', detail: 'these paths are still unmerged', paths: stillUnmerged }
  }

  let markers: string[]

  try {
    markers = await markerPaths(wt, markerBase(record))
  } catch (error) {
    return { code: 'markers-remaining', detail: `the marker check could not run: ${failureText(error)}` }
  }

  if (markers.length > 0) {
    return { code: 'markers-remaining', detail: 'conflict markers are still staged', paths: markers }
  }

  if (!(await lockfileIsCliOwned(wt, record)) || (await hasVerifiedRebuild(wt, record))) return null

  return rebuildLockfile(cwd, record)
}

/**
 * Run verify unless this exact tree already passed this exact command, and record the ignored
 * build output it created — passing or failing — so later scope checks do not read it as the resolver's.
 */
// A `.gitignore` is never absorbed: an untracked self-ignoring one is how a resolver would hide
// files from `git status`, which is what the ignored-set check exists to catch.
const verifyTree = async (
  cwd: string,
  record: ResolutionRecord,
  treeSha: string,
  command: string,
): Promise<VerifyResult> => {
  if (record.verified?.treeSha === treeSha && record.verified.command === command) {
    return { command, ok: true, reused: true }
  }

  const wt = record.worktreePath
  const ignoredBefore = new Set(await ignoredPaths(wt))
  const verify = await runVerify(wt, command)

  // Recorded on a failure too: the fix loop's next `--continue` scope-checks before verifying again,
  // and would otherwise blame the resolver for the failed run's `.eslintcache`/`.turbo/`/`*.tsbuildinfo`.
  const created = (await ignoredPaths(wt)).filter((file) => {
    return !ignoredBefore.has(file) && !liesUnderNodeModules(file) && path.posix.basename(file) !== '.gitignore'
  })

  record.ignoredByVerify = [...new Set([...(record.ignoredByVerify ?? []), ...created])]
  await writeRecord(cwd, record)

  return verify
}

/** Steps 2–8 for a resolution still mid-merge. */
const prepareUncommitted = async (
  cwd: string,
  record: ResolutionRecord,
  row: ContinuePlanRow,
  extraVerify?: string,
): Promise<ContinuePlanRow> => {
  const wt = record.worktreePath
  const blocked = await resolveIndex(cwd, record)

  if (blocked) return { ...row, blocked }

  const lockfileMerged = lockfileRebuilt(record)
  const treeSha = await writeTree(wt)

  // Before any commit, always: it also installs the `node_modules` a commit hook may shell into.
  const verify = await verifyTree(cwd, record, treeSha, verifyCommand(extraVerify))
  const verified = { ...row, treeSha, lockfileMerged, verify }

  if (!verify.ok) return blockRow(verified, 'verify-failed', verify.reason ?? 'the verify command failed')

  const afterVerify = await scopeViolations(wt, record)
  const unstaged = lines(await runGit(wt, ['diff', '--name-only']))

  if (afterVerify.length > 0 || unstaged.length > 0 || (await writeTree(wt)) !== treeSha) {
    return blockRow(verified, 'verify-mutated-tree', 'the verify step changed the tree', [
      ...new Set([...afterVerify, ...unstaged]),
    ])
  }

  if (!verify.reused) {
    record.verified = { treeSha, command: verify.command }
    await writeRecord(cwd, record)
  }

  return { ...verified, ...(await describeResolution(wt, record)) }
}
