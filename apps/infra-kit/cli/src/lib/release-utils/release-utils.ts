import { getProjectVersions, loadJiraConfigOptional } from 'src/integrations/jira'
import { OperationError } from 'src/lib/errors/operation-error'
import { logger } from 'src/lib/logger'
// Type-only cross-layer import: src/lib/prompts/types.ts is intentionally a
// zero-import leaf so it can be imported from any layer (including this one)
// without creating a cycle.
import type { BranchPickerItem } from 'src/lib/prompts/types'
import { displayLabel, formatBranchName, formatJiraName, parseBranchName, parseReleaseRef } from 'src/lib/release-id'
import type { ReleaseId } from 'src/lib/release-id'
import type { ReleaseType } from 'src/lib/release-type'

export interface JiraVersionInfo {
  description: string | null
  releaseDate: string | null
}

/**
 * Fetch every Jira fix version's description and planned release date, keyed by version name
 * (`v1.2.5` | `<name>`). Gracefully returns an empty map if Jira is unavailable.
 */
export const getJiraVersionInfo = async (): Promise<Map<string, JiraVersionInfo>> => {
  const info = new Map<string, JiraVersionInfo>()

  const jiraConfig = await loadJiraConfigOptional()

  if (!jiraConfig) return info

  try {
    const versions = await getProjectVersions(jiraConfig)

    for (const version of versions) {
      info.set(version.name, { description: version.description || null, releaseDate: version.releaseDate || null })
    }
  } catch (error) {
    // WARN, not ERROR: the only residue is cosmetic — release rows render without their Jira
    // description. Loud enough to name the likely cause, quiet enough not to claim the command
    // failed when it did not. MUST NOT rethrow: `worktrees list` awaits this inside a
    // `Promise.all`, so throwing here would take the whole listing down over missing decoration.
    logger.warn(
      { err: error },
      'Jira descriptions unavailable — the release list will render without them. If this persists, check JIRA_EMAIL / JIRA_TOKEN.',
    )
  }

  return info
}

/**
 * Jira version descriptions keyed by version name; versions without a description have no entry,
 * so a `.get()` miss reads the same for "no description" and "Jira unavailable".
 */
export const getJiraDescriptions = async (): Promise<Map<string, string>> => {
  const info = await getJiraVersionInfo()

  return new Map(
    [...info].flatMap(([name, { description }]) => {
      return description ? [[name, description] as const] : []
    }),
  )
}

/**
 * Format a version string with its release type tag, e.g. "1.2.5   [regular]"
 * When maxVersionLength is provided, pads the version for alignment.
 */
export const formatVersionLabel = (version: string, type: ReleaseType, maxVersionLength?: number): string => {
  const padding = maxVersionLength ? ' '.repeat(maxVersionLength - version.length + 3) : '   '
  const tag = `[${type}]`.padEnd(11)

  return `${version}${padding}${tag}`
}

interface FormatBranchChoicesArgs {
  branches: string[]
  descriptions: Map<string, string>
  types?: Map<string, ReleaseType>
}

interface ParsedBranchChoice {
  branch: string
  id: ReleaseId
  /** Human display label: `1.2.3` | `<name>`. */
  label: string
}

/**
 * Parse branches into release ids, dropping any that do not parse (lenient
 * discovery source). Exported for unit testing the version/name/junk split.
 */
export const parseBranchChoices = (branches: string[]): ParsedBranchChoice[] => {
  return branches.flatMap((branch) => {
    const id = parseBranchName(branch)

    if (!id) return []

    return [{ branch, id, label: displayLabel(id) }]
  })
}

/**
 * Resolve an operator-supplied release ref (version `1.2.3` / `v1.2.3` or name
 * `checkout-redesign`) to its branch name (`release/v1.2.3` | `release/<name>`).
 * Strict: surfaces a parse failure as an OperationError with remediation text.
 */
export const resolveReleaseBranch = (versionArg: string): string => {
  try {
    return formatBranchName(parseReleaseRef(versionArg))
  } catch (error) {
    // `OperationError` never renders `cause.message`, so without the excerpt the parser's reason —
    // including its `@date` hint for a pasted `release create` spec — would be dropped here.
    throw new OperationError(error, {
      operation: `resolve release ref "${versionArg}"`,
      remediation: 'pass a version (e.g. "1.2.5") or a release name (e.g. "checkout-redesign")',
      stderrExcerpt: error instanceof Error ? error.message : String(error),
    })
  }
}

/**
 * Render the human display label for a release branch: `1.2.3` | `<name>`. Falls back to the raw
 * branch when it does not parse as a release id — which is how the integration-branch deploy
 * target (`dev`, or `main` in the main flow) keeps its own name.
 */
export const releaseLabelFromBranch = (branch: string): string => {
  const id = parseBranchName(branch)

  return id ? displayLabel(id) : branch
}

/**
 * Render human display labels for a list of release branches, dropping any
 * branch that does not parse as a release id (lenient discovery contract).
 */
export const releaseBranchLabels = (branches: string[]): string[] => {
  return branches.flatMap((branch) => {
    const id = parseBranchName(branch)

    return id ? [displayLabel(id)] : []
  })
}

const deriveBranchType = (branch: string, types?: Map<string, ReleaseType>): ReleaseType | undefined => {
  return types ? types.get(branch) || 'regular' : undefined
}

/**
 * Format release branch names as Ink picker items. Labels and descriptions
 * are returned as separate fields — the picker renders and pads them itself.
 */
export const formatBranchPickerItems = (args: FormatBranchChoicesArgs): BranchPickerItem[] => {
  const { branches, descriptions, types } = args

  return parseBranchChoices(branches).map(({ branch, id, label }) => {
    return {
      value: branch,
      label,
      // Jira-descriptions map is keyed by the Jira version NAME (`v1.2.3` | `<name>`).
      description: descriptions.get(formatJiraName(id)),
      type: deriveBranchType(branch, types),
    }
  })
}
