import { lsRemoteHead } from 'src/integrations/git'
import { agentMode, hasAgentMode } from 'src/lib/agent-mode'
import { OperationError } from 'src/lib/errors/operation-error'
import { StructuredRefusalError } from 'src/lib/errors/structured-refusal-error'
import { logger } from 'src/lib/logger'
import { addHold, readHolds, removeHold } from 'src/lib/merge-dev-records'
import type { MergeDevHold } from 'src/lib/merge-dev-records'
import { formatBranchName, parseReleaseRef } from 'src/lib/release-id'

import type { SkippedEntry } from './merge-result'

export const releaseCommand = (branch: string): string => {
  return `infra-kit release merge-dev --no-hold --versions ${branch}`
}

/** The refusal for a command that names a held branch. */
export const heldError = (hold: MergeDevHold, operation: string): OperationError => {
  return new OperationError(undefined, {
    operation,
    stderrExcerpt: `${hold.branch} is held since ${hold.createdAt.slice(0, 10)}: ${hold.reason}`,
    remediation: `leave it out; only a human can release it, with \`${releaseCommand(hold.branch)}\``,
  })
}

export const toSkippedEntry = (hold: MergeDevHold): SkippedEntry => {
  return { branch: hold.branch, reason: 'held', detail: hold.reason }
}

/**
 * The rows for holds on branches with no open release PR. Nothing else would show them, and a hold
 * whose branch is gone would silently hold a later branch of the same name.
 */
export const describeUnlistedHolds = async (
  cwd: string,
  holds: MergeDevHold[],
  discovered: string[],
): Promise<SkippedEntry[]> => {
  const unlisted = holds.filter((hold) => {
    return !discovered.includes(hold.branch)
  })

  return Promise.all(
    unlisted.map(async (hold) => {
      if (await lsRemoteHead(cwd, hold.branch)) return toSkippedEntry(hold)

      return {
        branch: hold.branch,
        reason: 'held' as const,
        detail: `${hold.reason} — the branch is gone from origin; release the hold with \`${releaseCommand(hold.branch)}\``,
      }
    }),
  )
}

/**
 * Which of `branches` are held now, with the human's reason. Asked again right before a push: a verify
 * takes minutes, and that is when a human says "not that one".
 */
export const holdsOn = async (cwd: string, branches: string[]): Promise<Map<string, string>> => {
  return new Map(
    (await readHolds(cwd))
      .filter((hold) => {
        return branches.includes(hold.branch)
      })
      .map((hold) => {
        return [hold.branch, hold.reason] as const
      }),
  )
}

const assertNoneHeld = async (cwd: string, branches: string[]): Promise<void> => {
  const existing = (await readHolds(cwd)).find((hold) => {
    return branches.includes(hold.branch)
  })

  if (existing) throw heldError(existing, `hold ${existing.branch} again`)
}

/** `--hold "<reason>" --versions <v>`: store the human's refusal; a branch that is held stays as it is. */
export const holdBranches = async (cwd: string, branches: string[], reason: string): Promise<MergeDevHold[]> => {
  await assertNoneHeld(cwd, branches)

  const createdAt = new Date().toISOString()

  const added = branches.map((branch) => {
    return { branch, reason, createdAt }
  })

  for (const hold of added) {
    // Another process stored one since the check above: report its reason, not ours.
    if (!(await addHold(cwd, hold))) await assertNoneHeld(cwd, [hold.branch])

    logger.info(`⏸ ${hold.branch} is held: ${hold.reason}`)
  }

  return added
}

/** `--no-hold --versions <v>`: release holds. A human's command only. */
// Named from the holds file, not from the open releases: a hold whose branch is gone must still be
// releasable.
export const releaseHolds = async (cwd: string, versions: string[]): Promise<void> => {
  if (hasAgentMode()) {
    throw new StructuredRefusalError({ status: 'refused', agentMode: agentMode.source }, 2, {
      operation: 'release a hold',
      stderrExcerpt: '--no-hold is refused in agent mode: a human stored the refusal, and only a human takes it back',
      remediation: `ask the human to run \`infra-kit release merge-dev --no-hold --versions ${versions.join(',')}\` in their own shell`,
    })
  }

  const holds = await readHolds(cwd)

  const branches = versions.map((version) => {
    return formatBranchName(parseReleaseRef(version))
  })

  const unknown = branches.find((branch) => {
    return !holds.some((hold) => {
      return hold.branch === branch
    })
  })

  if (unknown) {
    const held = holds.map((hold) => {
      return hold.branch
    })

    throw new OperationError(undefined, {
      operation: `release the hold on ${unknown}`,
      stderrExcerpt: `${unknown} is not held`,
      remediation: held.length > 0 ? `pass one of: ${held.join(', ')}` : 'no branch is held',
    })
  }

  for (const branch of branches) {
    await removeHold(cwd, branch)
  }

  logger.info(`▶️ Released the hold on ${branches.join(', ')}`)
}
