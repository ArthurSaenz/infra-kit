import fs from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { $ } from 'zx'

import { lsRemoteHead, pushAtomic } from 'src/integrations/git'
import { agentMode } from 'src/lib/agent-mode'
import { confirmOrExit } from 'src/lib/command-echo'
import { matchesCommandDeclined } from 'src/lib/errors/command-declined-error'
import { OperationError } from 'src/lib/errors/operation-error'
import { StructuredRefusalError } from 'src/lib/errors/structured-refusal-error'
import { resolveIntegrationBranch } from 'src/lib/git-flow'
import { logger } from 'src/lib/logger'
import type { MergeDevHold, ResolutionRecord } from 'src/lib/merge-dev-records'
import { writeRecord } from 'src/lib/merge-dev-records'
import { rerunArgv } from 'src/lib/parsed-argv'

import { failureText, outputTail } from '../failure-text'
import { mergeMessage, reclassify } from '../merge-run'
import type { ReclassifyResult } from '../merge-run'
import { reportProgress } from '../progress'
import { outsideEditsText } from './edit-scope'
import { commitParents } from './git-probes'
import { git } from './git-text'
import { prepareBranch } from './prepare'
import { discardResolution, idleOutcome } from './record-logic'
import { selectRecords } from './select-records'
import type {
  Blocked,
  BlockedCode,
  ContinuePlanRow,
  ResolutionResultEntry,
  ResolutionResultStatus,
  ResolutionRunOutcome,
} from './types'

const COMMIT_TIMEOUT_MS = 120_000

/** `git commit` that can never wait on a human: no terminal prompt, no stdin, no controlling TTY. */
// `detached` puts git in its own session and process group, so a hook or a gpg pinentry that opens
// `/dev/tty` fails instead of hanging the run, and a hook that hangs anyway is killed as a group at
// the timeout. Either way it is `hook-failed`, never retried.
// `message` is the whole one: without `-m` git takes MERGE_MSG, which a resolver could have edited and
// which lists the conflicts as comments.
export const commitMerge = async (
  cwd: string,
  message: string,
  timeoutMs = COMMIT_TIMEOUT_MS,
): Promise<{ ok: true } | { ok: false; reason: string }> => {
  const commit = $({
    cwd,
    quiet: true,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  })`git commit --cleanup=strip -m ${message}`

  let timedOut = false

  const timer = setTimeout(() => {
    timedOut = true

    const pid = commit.child?.pid

    try {
      if (pid) process.kill(-pid, 'SIGKILL')
    } catch {
      // Already gone.
    }
  }, timeoutMs)

  try {
    await commit

    return { ok: true }
  } catch (error) {
    if (!timedOut) return { ok: false, reason: failureText(error) }

    // A git killed mid-commit leaves its index lock behind, which would fail every later
    // `--continue` in this CLI-owned worktree with "index.lock exists".
    const lock = (await git(cwd, ['rev-parse', '--git-path', 'index.lock'])).trim()

    await fs.rm(path.resolve(cwd, lock), { force: true })

    return { ok: false, reason: `git commit timed out after ${timeoutMs}ms` }
  } finally {
    clearTimeout(timer)
  }
}

const BLOCKED_STATUS: Partial<Record<BlockedCode, ResolutionResultStatus>> = {
  'verify-failed': 'verify-failed',
  'tree-changed': 'tree-changed',
}

const blockedResult = (row: ContinuePlanRow): ResolutionResultEntry => {
  const blocked = row.blocked as Blocked

  return {
    branch: row.branch,
    status: BLOCKED_STATUS[blocked.code] ?? 'blocked',
    conflictPaths: row.conflictPaths,
    pushed: false,
    reason: [`${blocked.code}: ${blocked.detail}`, ...(blocked.paths ? [`(${blocked.paths.join(', ')})`] : [])].join(
      ' ',
    ),
    blocked,
  }
}

/** Step 10: commit an approved tree, then prove the commit is exactly what was approved. */
const commitApproved = async (
  cwd: string,
  row: ContinuePlanRow,
  record: ResolutionRecord,
  approvedTree: string,
): Promise<{ sha: string } | ResolutionResultEntry> => {
  const wt = record.worktreePath

  const fail = (status: ResolutionResultStatus, reason: string, extra: Partial<ResolutionResultEntry> = {}) => {
    return { branch: row.branch, status, conflictPaths: row.conflictPaths, pushed: false, reason, ...extra }
  }

  if (row.treeSha !== approvedTree) {
    return fail(
      'tree-changed',
      `the resolution is tree ${row.treeSha} but the approved tree is ${approvedTree} — preview again`,
    )
  }

  if (row.committed && row.mergeSha) return { sha: row.mergeSha }

  const subject = mergeMessage(`origin/${await resolveIntegrationBranch()}`, row.branch)
  const edits = outsideEditsText(row.outsideConflict ?? [], row.flagged ?? [])
  const committed = await commitMerge(wt, edits ? `${subject}\n\n${edits}` : subject)

  if (!committed.ok) return fail('hook-failed', committed.reason)

  const sha = (await git(wt, ['rev-parse', 'HEAD'])).trim()
  const tree = (await git(wt, ['rev-parse', 'HEAD^{tree}'])).trim()

  if (tree !== row.treeSha) {
    record.unapprovedCommit = sha
    await writeRecord(cwd, record)

    return fail(
      'tree-changed',
      `a commit hook rewrote the tree (${tree}, approved ${row.treeSha}) — run --abort, then hand off again`,
      { mergeSha: sha },
    )
  }

  const parents = await commitParents(wt)

  if (parents.length !== 2 || parents[0] !== record.baseSha || parents[1] !== record.devSha) {
    const blocked: Blocked = {
      code: 'parents-mismatch',
      detail: `commit parents are ${parents.join(' ')}, expected ${record.baseSha} ${record.devSha}`,
    }

    return fail('blocked', `parents-mismatch: ${blocked.detail}`, { mergeSha: sha, blocked })
  }

  return { sha }
}

/** Step 11: drop a branch origin already carries the recorded dev in, and block any other movement. */
const reclassifyAgainstRecord = async (
  cwd: string,
  record: ResolutionRecord,
  sha: string,
): Promise<'keep' | ResolutionResultEntry> => {
  const entry = (status: ResolutionResultStatus, reason?: string, blocked?: Blocked): ResolutionResultEntry => {
    return {
      branch: record.branch,
      status,
      mergeSha: sha,
      conflictPaths: record.conflictPaths,
      pushed: false,
      ...(reason ? { reason } : {}),
      ...(blocked ? { blocked } : {}),
    }
  }

  let reclassified: ReclassifyResult

  try {
    reclassified = await reclassify(cwd, [{ branch: record.branch, sha, baseSha: record.baseSha }], record.devSha)
  } catch (error) {
    const blocked: Blocked = { code: 'parents-mismatch', detail: `origin/${record.branch}: ${failureText(error)}` }

    return entry('blocked', `parents-mismatch: ${blocked.detail}`, blocked)
  }

  if (reclassified.nowUpToDate.includes(record.branch))
    return entry('up-to-date', `origin/${record.branch} already carries ${record.devSha}`)

  const move = reclassified.moved.get(record.branch)

  if (!move) return 'keep'

  return entry('blocked', `parents-mismatch: ${move.reason}`, { code: 'parents-mismatch', detail: move.reason })
}

const renderRows = (rows: ContinuePlanRow[]): void => {
  logger.info('\n📋 Resolution preview:')

  for (const row of rows) {
    if (row.blocked) {
      logger.info(`  ${row.branch} — BLOCKED ${row.blocked.code}: ${row.blocked.detail}`)
    } else {
      logger.info(`  ${row.branch} — ready${row.committed ? ' (already committed)' : ''}: tree ${row.treeSha}`)

      const edits = outsideEditsText(row.outsideConflict ?? [], row.flagged ?? [])

      if (edits) logger.info(edits.replace(/^/gm, '    '))
    }
  }
}

/**
 * `release merge-dev --continue`: check each selected resolution, show it, and on approval commit,
 * re-check against origin and push the ready ones in one atomic set.
 */
export const continueResolutions = async (args: {
  cwd: string
  versions?: string | string[]
  all?: boolean
  verify?: string
  /** branch → the tree the human approved, from the confirming argv's `--tree`. */
  trees?: Map<string, string>
  holds: MergeDevHold[]
  confirmedCommand: boolean | undefined
}): Promise<ResolutionRunOutcome> => {
  const { cwd, versions, all, verify, trees = new Map<string, string>(), holds, confirmedCommand } = args
  const records = await selectRecords({ cwd, versions, all, holds })

  if (records.length === 0) {
    logger.info('ℹ️ No merge-dev resolutions in progress')

    return idleOutcome()
  }

  if (confirmedCommand) return executeContinue(cwd, records, verify, trees)

  const rows: ContinuePlanRow[] = []

  for (const [index, record] of records.entries()) {
    const startedAt = Date.now()
    const row = await prepareBranch(cwd, record, verify)

    if (!row.blocked && !row.committed && row.treeSha) {
      record.previewedTree = row.treeSha
      await writeRecord(cwd, record)
    }

    rows.push(row)

    reportProgress({
      index: index + 1,
      total: records.length,
      branch: record.branch,
      outcome: row.blocked ? `blocked: ${row.blocked.code}` : 'ready',
      durationMs: Date.now() - startedAt,
    })
  }

  renderRows(rows)

  const plan = { branches: rows }

  const ready = rows.filter((row): row is ContinuePlanRow & { treeSha: string } => {
    return !row.blocked && row.treeSha !== undefined
  })

  if (ready.length === 0) {
    const message = `every selected resolution is blocked — ${rows
      .map((row) => {
        return `${row.branch}: ${row.blocked?.code}`
      })
      .join(', ')}`

    throw new StructuredRefusalError({ status: 'refused', message, plan, agentMode: agentMode.source }, 2, {
      operation: 'continue the merge-dev resolutions',
      stderrExcerpt: message,
      remediation: 'fix the paths each row names, then preview again — or drop it with --abort',
    })
  }

  const approved = new Map(
    ready.map((row) => {
      return [row.branch, row.treeSha] as const
    }),
  )

  try {
    await confirmOrExit(
      confirmedCommand,
      `Commit and push the resolved merges for: ${[...approved.keys()].join(', ')}?`,
      { plan, rerun: rerunWithTrees(approved) },
    )
  } catch (error) {
    if (!matchesCommandDeclined(error)) throw error

    return { ...idleOutcome(), declined: true }
  }

  const readyRecords = records.filter((record) => {
    return approved.has(record.branch)
  })

  const outcome = await executeContinue(cwd, readyRecords, verify, approved)

  const blocked = rows.filter((row) => {
    return row.blocked
  })

  return { ...outcome, results: [...outcome.results, ...blocked.map(blockedResult)] }
}

/** `branch=tree[,branch=tree…]`, one or many — the `--tree` value a preview's `rerun` carries. */
export const parseTrees = (specs: string | string[] | undefined): Map<string, string> => {
  const trees = new Map<string, string>()

  const tokens = (Array.isArray(specs) ? specs : [specs ?? '']).flatMap((spec) => {
    return spec.split(',')
  })

  for (const token of tokens.map((part) => {
    return part.trim()
  })) {
    if (token.length === 0) continue

    const match = /^(.+)=([0-9a-f]{40,64})$/.exec(token)

    if (!match?.[1] || !match[2]) {
      throw new OperationError(undefined, {
        operation: 'read --tree',
        stderrExcerpt: `"${token}" is not <branch>=<tree sha>`,
        remediation: 'run the rerun a --continue preview printed, unchanged',
      })
    }

    trees.set(match[1], match[2])
  }

  return trees
}

/** What selects branches or trees in a `--continue` argv; the ones here take a value. */
const SELECTION_OPTIONS = ['--tree', '--versions', '-v']
const SELECTION_FLAGS = new Set(['--all', '-a', '--yes', '-y'])

/**
 * The preview's own argv narrowed to the ready branches, with the approved trees bound into it, so
 * `--yes` can commit nothing else — and does not verify a blocked branch a second time.
 */
const rerunWithTrees = (trees: Map<string, string>): string[] => {
  const args: string[] = []
  let skipValue = false

  for (const token of rerunArgv()) {
    const isSelection =
      SELECTION_FLAGS.has(token) ||
      SELECTION_OPTIONS.some((option) => {
        return token === option || token.startsWith(option.startsWith('--') ? `${option}=` : option)
      })

    if (!skipValue && !isSelection) args.push(token)

    skipValue = !skipValue && SELECTION_OPTIONS.includes(token)
  }

  const treeSpecs = [...trees].map(([branch, tree]) => {
    return `${branch}=${tree}`
  })

  return [...args, '--versions', [...trees.keys()].join(','), '--tree', treeSpecs.join(','), '--yes']
}

/** A commit to push, with what its report row says about the edits in it. */
interface ReadyCommit extends Pick<ResolutionResultEntry, 'outsideConflict' | 'flagged'> {
  sha: string
}

/** Steps 10–11 for one branch: the pushable commit, or the branch's terminal result. */
const commitAndReclassify = async (
  cwd: string,
  record: ResolutionRecord,
  verify: string | undefined,
  approvedTree: string | undefined,
): Promise<ReadyCommit | ResolutionResultEntry> => {
  // The approval is the tree named in the confirming argv (`--tree`), never state a later preview
  // could have overwritten. Checked before any work: a verify of this branch could push nothing.
  if (!approvedTree) {
    return {
      branch: record.branch,
      status: 'tree-changed',
      conflictPaths: record.conflictPaths,
      pushed: false,
      reason: `not approved: the preview this --yes came from had no ready tree for ${record.branch} — preview again`,
    }
  }

  const row = await prepareBranch(cwd, record, verify)

  if (row.blocked) return blockedResult(row)

  const committed = await commitApproved(cwd, row, record, approvedTree)

  if (!('sha' in committed)) return committed

  const reclassified = await reclassifyAgainstRecord(cwd, record, committed.sha)

  return reclassified === 'keep'
    ? { ...committed, outsideConflict: row.outsideConflict, flagged: row.flagged }
    : reclassified
}

/** Step 12: one atomic push, then look at origin rather than trusting a failed push's exit. */
const pushResolved = async (
  cwd: string,
  toPush: { record: ResolutionRecord; commit: ReadyCommit }[],
): Promise<Pick<ResolutionRunOutcome, 'results' | 'atomicPush'>> => {
  if (toPush.length === 0) return { results: [], atomicPush: { attempted: false, aborted: false } }

  const refs = toPush.map((item) => {
    return { branch: item.record.branch, sha: item.commit.sha }
  })

  logger.info(
    `\n⬆️  Pushing atomically: ${refs
      .map((ref) => {
        return ref.branch
      })
      .join(', ')}`,
  )

  const pushed = await pushAtomic(cwd, refs)
  const results: ResolutionResultEntry[] = []

  for (const item of toPush) {
    // A push that landed but lost its response reads as "aborted"; only origin knows.
    const landed = pushed.pushed || (await lsRemoteHead(cwd, item.record.branch)) === item.commit.sha

    results.push({
      branch: item.record.branch,
      status: landed ? 'merged' : 'push-aborted',
      mergeSha: item.commit.sha,
      conflictPaths: item.record.conflictPaths,
      outsideConflict: item.commit.outsideConflict,
      flagged: item.commit.flagged,
      pushed: landed,
      ...(landed ? {} : { reason: outputTail(pushed.stderr) }),
    })
  }

  return {
    results,
    atomicPush: {
      attempted: true,
      aborted: !pushed.pushed,
      ...(pushed.pushed ? {} : { abortedBy: outputTail(pushed.stderr) }),
    },
  }
}

const executeContinue = async (
  cwd: string,
  records: ResolutionRecord[],
  verify: string | undefined,
  trees: Map<string, string>,
): Promise<ResolutionRunOutcome> => {
  const settled: ResolutionResultEntry[] = []
  const toPush: { record: ResolutionRecord; commit: ReadyCommit }[] = []

  for (const [index, record] of records.entries()) {
    const startedAt = Date.now()
    const outcome = await commitAndReclassify(cwd, record, verify, trees.get(record.branch))

    reportProgress({
      index: index + 1,
      total: records.length,
      branch: record.branch,
      outcome: 'sha' in outcome ? 'committed' : outcome.status,
      durationMs: Date.now() - startedAt,
    })

    if ('sha' in outcome) {
      toPush.push({ record, commit: outcome })
    } else {
      settled.push(outcome)
    }
  }

  const pushed = await pushResolved(cwd, toPush)
  const results = [...settled, ...pushed.results]

  // A resolution is moot once origin carries its dev commit, whoever put it there.
  const finished = records.filter((record) => {
    return results.some((result) => {
      return result.branch === record.branch && (result.pushed || result.status === 'up-to-date')
    })
  })

  for (const record of finished) {
    await discardResolution(cwd, record.branch, record.worktreePath)
  }

  const order = records.map((record) => {
    return record.branch
  })

  results.sort((a, b) => {
    return order.indexOf(a.branch) - order.indexOf(b.branch)
  })

  return { results, atomicPush: pushed.atomicPush, declined: false }
}
