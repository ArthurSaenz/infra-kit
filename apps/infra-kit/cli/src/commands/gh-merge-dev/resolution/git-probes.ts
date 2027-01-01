import { Buffer } from 'node:buffer'
import fs from 'node:fs/promises'
import path from 'node:path'

import { readGitCommonDir, runGit, splitNul } from 'src/integrations/git'
import { OperationError } from 'src/lib/errors/operation-error'
import type { ResolutionRecord } from 'src/lib/merge-dev-records'

import { LOCKFILE } from '../lockfile-merge'
import { flagPaths } from './edit-scope'
import type { OutsideEdit } from './edit-scope'
import { lines, succeeds } from './git-text'
import { lockfileRebuilt, scopeOf } from './record-logic'
import type { ContinuePlanRow } from './types'

const RESOLUTION_DIFF_CAP = 64 * 1024

const matchesManifest = (file: string): boolean => {
  return path.posix.basename(file) === 'package.json'
}

/**
 * Whether `--continue` rebuilds the lockfile from dev — and so may change it. Never the resolver's:
 * git's own merge of it stands unless it conflicted, both sides changed it, or a manifest was edited.
 */
// Rebuilding on every manifest dev touched would re-resolve the release's ranged pins for a failure
// the lockfile had no part in. Once rebuilt it stays the CLI's, so reverting the manifest edit
// cannot leave a hand-made lockfile behind.
export const lockfileIsCliOwned = async (cwd: string, record: ResolutionRecord): Promise<boolean> => {
  if (record.conflictPaths.includes(LOCKFILE)) return true
  // A conflict handed off by a CLI older than `editablePaths` there: no manifest outside it was editable.
  if (!record.editablePaths) return false
  if (record.lockfileBothSides || record.lockfileBlob !== undefined) return true

  const staged = splitNul(
    await runGit(cwd, ['diff', '--cached', '--name-only', '-z', '--no-renames', record.autoMergeTree]),
  )

  return [...(await worktreeSideChanges(cwd)), ...staged].some(matchesManifest)
}

export const unmergedPaths = async (cwd: string): Promise<string[]> => {
  return splitNul(await runGit(cwd, ['diff', '--name-only', '-z', '--diff-filter=U']))
}

/** Every ignored path `git status` reports, one per file (`--untracked-files=all`). */
export const ignoredPaths = async (cwd: string): Promise<string[]> => {
  const fields = splitNul(
    await runGit(cwd, ['status', '--porcelain', '-z', '--untracked-files=all', '--ignored=matching']),
  )

  return fields
    .filter((field) => {
      return field.startsWith('!! ')
    })
    .map((field) => {
      return field.slice(3)
    })
}

/**
 * Conflicted files rerere already rewrote from a recorded resolution — still unmerged in the index,
 * but no longer in `rerere remaining`.
 */
// `rerere remaining` prints nothing when rerere is off, which would read as "rerere resolved
// everything"; so it is consulted only when rerere is on (git's own rule: `rerere.enabled`, or unset
// with an `rr-cache` directory present).
export const rererePreResolvedPaths = async (cwd: string, unmerged: string[]): Promise<string[]> => {
  const configured = (
    await runGit(cwd, ['config', '--type=bool', '--get', 'rerere.enabled']).catch(() => {
      return ''
    })
  ).trim()

  const hasCache = await succeeds(fs.stat(path.join(await readGitCommonDir(cwd), 'rr-cache')))

  if (configured === 'false' || (configured === '' && !hasCache)) return []

  const remaining = new Set(lines(await runGit(cwd, ['rerere', 'remaining'])))

  return unmerged.filter((file) => {
    return !remaining.has(file)
  })
}

export const liesUnderNodeModules = (file: string): boolean => {
  return file.split('/').includes('node_modules')
}

/** `.omc/`: an agent's tooling writes its session state into whatever checkout it works in. */
const liesUnderAgentState = (file: string): boolean => {
  return file.split('/').includes('.omc')
}

/**
 * Every path the resolver touched outside the conflicted set, or hid from `git status`. Empty
 * means the scope check passed.
 */
// Four independent reads, because each is blind where another sees:
// - porcelain's worktree column (Y) and `??` catch unstaged and untracked edits; the index column
//   is skipped because it legitimately carries git's auto-merged dev changes;
// - the index diff against AUTO_MERGE catches an out-of-scope edit that was STAGED;
// - the ignored set, diffed against the hand-off snapshot, catches files `.gitignore` hides —
//   including a self-hiding untracked `sub/.gitignore` of `*`; only `node_modules/` and `.omc/` may
//   appear;
// - `ls-files -v` catches assume-unchanged (lowercase tag) and skip-worktree (`S`), both of which
//   make `git status` blind to an edit of that path.
export const scopeViolations = async (cwd: string, record: ResolutionRecord): Promise<string[]> => {
  const allowed = new Set(scopeOf(record))

  if (await lockfileIsCliOwned(cwd, record)) allowed.add(LOCKFILE)

  const knownIgnored = new Set([...record.ignoredAtHandoff, ...(record.ignoredByVerify ?? [])])

  const staged = splitNul(
    await runGit(cwd, ['diff', '--cached', '--name-only', '-z', '--no-renames', record.autoMergeTree]),
  )

  const touched = [...(await worktreeSideChanges(cwd)), ...staged].filter((file) => {
    return !allowed.has(file)
  })

  const newlyIgnored = (await ignoredPaths(cwd)).filter((file) => {
    return !knownIgnored.has(file) && !liesUnderNodeModules(file) && !liesUnderAgentState(file)
  })

  return [...new Set([...touched, ...newlyIgnored, ...(await hiddenByIndexFlags(cwd))])].sort()
}

/** Paths with a worktree-side change (porcelain Y column) or untracked (`??`). */
export const worktreeSideChanges = async (cwd: string): Promise<string[]> => {
  const fields = splitNul(await runGit(cwd, ['status', '--porcelain', '-z', '--untracked-files=all']))
  const changed: string[] = []
  let isRenameSource = false

  for (const field of fields) {
    if (isRenameSource) {
      isRenameSource = false
      continue
    }

    const [x, y] = field

    if (y !== ' ') changed.push(field.slice(3))

    // A rename record carries its source path as the next NUL field.
    isRenameSource = x === 'R' || x === 'C'
  }

  return changed
}

/** Paths flagged assume-unchanged (lowercase tag) or skip-worktree (`S`) in `ls-files -v`. */
const hiddenByIndexFlags = async (cwd: string): Promise<string[]> => {
  return (await runGit(cwd, ['ls-files', '-v']))
    .split('\n')
    .filter((line) => {
      const tag = line.charAt(0)

      return tag === 'S' || (tag !== '' && tag !== tag.toUpperCase())
    })
    .map((line) => {
      return line.slice(2)
    })
}

/**
 * Staged files that still carry a conflict marker; the lockfile is rebuilt separately. Throws when
 * git itself failed, so a broken check can never read as "no markers".
 */
export const markerPaths = async (cwd: string, against: string): Promise<string[]> => {
  const exclude = `:(exclude)${LOCKFILE}`

  try {
    await runGit(cwd, ['diff', '--cached', '--check', against, '--', '.', exclude])

    return []
  } catch (error) {
    const { stdout = '', stderr = '', exitCode } = error as { stdout?: string; stderr?: string; exitCode?: number }

    // `--check` reports its findings on stdout with a non-zero exit and nothing on stderr; anything
    // else is git failing to run the check at all.
    if (stderr.trim().length > 0 || stdout.trim().length === 0 || (exitCode !== 1 && exitCode !== 2)) {
      throw new OperationError(error, { operation: 'check the staged resolution for conflict markers' })
    }

    // `--check` also reports whitespace errors, which dev's own changes may carry; only markers count.
    const found = new Set<string>()

    for (const line of stdout.split('\n')) {
      const match = /^(.*):\d+: leftover conflict marker/.exec(line)

      if (match?.[1]) found.add(match[1])
    }

    return [...found].sort()
  }
}

/** Stage the conflicted paths the resolver edited or deleted. `-A` stages deletions too. */
export const stageConflictPaths = async (cwd: string, conflictPaths: string[]): Promise<void> => {
  const present: string[] = []

  // A path gone from both the index and the disk (a staged deletion, a rename/rename source) is
  // already resolved, and naming it would fail the whole `git add` with "pathspec did not match".
  for (const file of conflictPaths) {
    const onDisk = await succeeds(fs.lstat(path.join(cwd, file)))
    const inIndex = onDisk || (await runGit(cwd, ['--literal-pathspecs', 'ls-files', '--', file])).length > 0

    if (inIndex) present.push(file)
  }

  if (present.length > 0) await runGit(cwd, ['--literal-pathspecs', 'add', '-A', '--', ...present])
}

export const writeTree = async (cwd: string): Promise<string> => {
  return (await runGit(cwd, ['write-tree'])).trim()
}

export const commitParents = async (cwd: string): Promise<string[]> => {
  return (await runGit(cwd, ['rev-list', '--parents', '-n', '1', 'HEAD'])).trim().split(' ').slice(1)
}

/** What the resolver changed in files git merged without a conflict; the lockfile is the CLI's. */
const outsideEdits = async (cwd: string, record: ResolutionRecord): Promise<OutsideEdit[]> => {
  const against = ['diff', '--cached', '-z', '--no-renames']
  const conflicted = new Set([...record.conflictPaths, LOCKFILE])

  const deleted = new Set(
    splitNul(await runGit(cwd, [...against, '--name-only', '--diff-filter=D', record.autoMergeTree])),
  )

  return splitNul(await runGit(cwd, [...against, '--numstat', record.autoMergeTree])).flatMap((field) => {
    const [added = '', removed = '', ...rest] = field.split('\t')
    const file = rest.join('\t')

    if (conflicted.has(file)) return []

    // git prints `-` for both counts of a binary file.
    return [
      {
        path: file,
        added: Number(added) || 0,
        removed: Number(removed) || 0,
        ...(deleted.has(file) ? { deleted: true } : {}),
      },
    ]
  })
}

/** The resolution itself — the index against AUTO_MERGE — with rerere's files labelled as such. */
export const describeResolution = async (
  cwd: string,
  record: ResolutionRecord,
): Promise<
  Pick<
    ContinuePlanRow,
    'diffStat' | 'resolutionDiff' | 'resolutionDiffTruncated' | 'lockfileDiffStat' | 'outsideConflict' | 'flagged'
  >
> => {
  const outsideConflict = await outsideEdits(cwd, record)
  const diffStat = (await runGit(cwd, ['diff', '--cached', '--stat', record.autoMergeTree])).trim()

  const lockfileStat = async (against: string): Promise<string> => {
    return (await runGit(cwd, ['diff', '--cached', '--stat', against, '--', LOCKFILE])).trim()
  }

  // The lockfile's own diff is too large to review; its size against each side is what a human can
  // judge — against dev it should show only what the release branch itself added.
  const lockfileDiffStat = lockfileRebuilt(record)
    ? { vsDev: await lockfileStat(record.devSha), vsBase: await lockfileStat(record.baseSha) }
    : undefined

  const raw = await runGit(cwd, ['diff', '--cached', record.autoMergeTree, '--', '.', `:(exclude)${LOCKFILE}`])
  const rerere = new Set(record.rererePreResolved)

  const labelled = raw
    .split(/^(?=diff --git )/m)
    .map((section) => {
      const file = /^diff --git a\/(.*) b\//.exec(section)?.[1]

      return file && rerere.has(file) ? `# rerere (recorded resolution)\n${section}` : section
    })
    .join('')

  const truncated = Buffer.byteLength(labelled) > RESOLUTION_DIFF_CAP

  return {
    diffStat,
    outsideConflict,
    flagged: flagPaths(outsideConflict, record.conflictPaths),
    ...(lockfileDiffStat ? { lockfileDiffStat } : {}),
    resolutionDiff: truncated ? Buffer.from(labelled).subarray(0, RESOLUTION_DIFF_CAP).toString() : labelled,
    resolutionDiffTruncated: truncated,
  }
}
