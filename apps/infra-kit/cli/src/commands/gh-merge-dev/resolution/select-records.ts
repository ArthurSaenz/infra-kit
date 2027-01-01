import { OperationError } from 'src/lib/errors/operation-error'
import type { MergeDevHold, ResolutionRecord } from 'src/lib/merge-dev-records'
import { listRecords, readRecord, recordPath } from 'src/lib/merge-dev-records'
import { pickReleaseBranches } from 'src/lib/prompts/release-picker'
import { formatBranchName, parseReleaseRef } from 'src/lib/release-id'
import { formatBranchPickerItems } from 'src/lib/release-utils'

import { heldError } from '../holds'

/** The resolution of one named branch. Reads only its own file, so a broken one stops no other branch. */
const selectNamed = async (cwd: string, token: string, holds: MergeDevHold[]): Promise<ResolutionRecord> => {
  const branch = formatBranchName(parseReleaseRef(token))

  const hold = holds.find((candidate) => {
    return candidate.branch === branch
  })

  if (hold) throw heldError(hold, `continue the resolution for "${token}"`)

  const record = await readRecord(await recordPath(cwd, branch))

  if (record) return record

  const available = (await listRecords(cwd)).map((candidate) => {
    return candidate.branch
  })

  throw new OperationError(undefined, {
    operation: `select the resolution for "${token}"`,
    stderrExcerpt: `${branch} has no resolution in progress`,
    remediation:
      available.length > 0
        ? `pass one of: ${available.join(', ')}`
        : 'start one with release merge-dev --keep-conflicts',
  })
}

/**
 * The resolutions a `--continue`/`--abort` run acts on: named by `--versions`, every one under
 * `--all`, or picked interactively.
 *
 * A branch a human holds is never part of `--all` or the picker. Named, it is refused, unless
 * `allowHeld`: `--abort` of a named branch drops the worktree and leaves the hold.
 */
export const selectRecords = async (args: {
  cwd: string
  versions?: string | string[]
  all?: boolean
  holds: MergeDevHold[]
  allowHeld?: boolean
}): Promise<ResolutionRecord[]> => {
  const { cwd, versions, all, holds, allowHeld = false } = args

  if (versions !== undefined) {
    const tokens = (Array.isArray(versions) ? versions : versions.split(','))
      .map((token) => {
        return token.trim()
      })
      .filter((token) => {
        return token.length > 0
      })

    return Promise.all(
      tokens.map((token) => {
        return selectNamed(cwd, token, allowHeld ? [] : holds)
      }),
    )
  }

  const records = await listRecords(cwd)

  const free = records.filter((record) => {
    return !holds.some((hold) => {
      return hold.branch === record.branch
    })
  })

  if (all || free.length === 0) return free

  const branches = free.map((record) => {
    return record.branch
  })

  const picked = await pickReleaseBranches(formatBranchPickerItems({ branches, descriptions: new Map() }), {
    required: true,
  })

  return free.filter((record) => {
    return picked.includes(record.branch)
  })
}
