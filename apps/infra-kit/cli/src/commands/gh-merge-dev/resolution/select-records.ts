import { OperationError } from 'src/lib/errors/operation-error'
import type { ResolutionRecord } from 'src/lib/merge-dev-records'
import { listRecords } from 'src/lib/merge-dev-records'
import { pickReleaseBranches } from 'src/lib/prompts/release-picker'
import { formatBranchName, parseReleaseRef } from 'src/lib/release-id'
import { formatBranchPickerItems } from 'src/lib/release-utils'

/**
 * The resolutions a `--continue`/`--abort` run acts on: named by `--versions`, every one under
 * `--all`, or picked interactively.
 */
export const selectRecords = async (args: {
  cwd: string
  versions?: string | string[]
  all?: boolean
}): Promise<ResolutionRecord[]> => {
  const { cwd, versions, all } = args
  const records = await listRecords(cwd)

  const available = records.map((record) => {
    return record.branch
  })

  if (versions !== undefined) {
    const tokens = (Array.isArray(versions) ? versions : versions.split(','))
      .map((token) => {
        return token.trim()
      })
      .filter((token) => {
        return token.length > 0
      })

    return tokens.map((token) => {
      const branch = formatBranchName(parseReleaseRef(token))

      const record = records.find((candidate) => {
        return candidate.branch === branch
      })

      if (!record) {
        throw new OperationError(undefined, {
          operation: `select the resolution for "${token}"`,
          stderrExcerpt: `${branch} has no resolution in progress`,
          remediation:
            available.length > 0
              ? `pass one of: ${available.join(', ')}`
              : 'start one with release merge-dev --keep-conflicts',
        })
      }

      return record
    })
  }

  if (all || records.length === 0) return records

  const picked = await pickReleaseBranches(formatBranchPickerItems({ branches: available, descriptions: new Map() }), {
    required: true,
  })

  return records.filter((record) => {
    return picked.includes(record.branch)
  })
}
