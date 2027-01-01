import path from 'node:path'

const CHECK_CONFIG = /^(?:eslint-suppressions\.json|eslint\.config\..+|tsconfig.*\.json|vitest\.(?:config|setup)\..+)$/

/**
 * Lint, TypeScript and Vitest configuration: editing it can make a check quiet instead of the code
 * right, so a resolver may touch it only where git itself left a conflict.
 *
 * @example
 * matchesCheckConfig('packages/a/tsconfig.build.json') // => true
 */
export const matchesCheckConfig = (file: string): boolean => {
  return CHECK_CONFIG.test(path.posix.basename(file))
}

/** Files that decide what is deployed, or which checks run: the whole path, or a file name anywhere. */
const DEPLOY_OR_GATE = [
  /(?:^|\/)serverless[^/]*\.ya?ml$/,
  /(?:^|\/)deploy\.ts$/,
  /(?:^|\/)infra-kit[^/]*$/,
  /\.tf$/,
  /^\.github\//,
  /^devops\//,
  /^package\.json$/,
]

export interface OutsideEdit {
  path: string
  /** Lines; 0 for a binary file. */
  added: number
  removed: number
  deleted?: boolean
}

export interface FlaggedPath {
  path: string
  why: string
}

const flagReason = (edit: OutsideEdit): string | undefined => {
  if (edit.deleted) return 'deleted outside the conflicts'

  return DEPLOY_OR_GATE.some((pattern) => {
    return pattern.test(edit.path)
  })
    ? 'a deployment or gate file edited outside the conflicts'
    : undefined
}

/** The edits a human should look at first. */
export const flagPaths = (outside: OutsideEdit[], conflictPaths: string[]): FlaggedPath[] => {
  const edited = outside.flatMap((edit) => {
    const why = flagReason(edit)

    return why ? [{ path: edit.path, why }] : []
  })

  const resolvedConfig = conflictPaths.filter(matchesCheckConfig).map((file) => {
    return { path: file, why: 'check configuration resolved inside a conflict' }
  })

  return [...edited, ...resolvedConfig]
}

const LISTED_EDITS = 20

/**
 * The list for the merge commit's body, flagged edits first; empty when there is nothing to list.
 *
 * @example
 * outsideEditsText([{ path: 'b.ts', added: 1, removed: 2 }], [])
 * // => 'Edits outside conflicts (1):\n- b.ts (+1 -2)'
 */
export const outsideEditsText = (outside: OutsideEdit[], flagged: FlaggedPath[]): string => {
  if (outside.length === 0) return ''

  const flaggedPaths = new Set(
    flagged.map((entry) => {
      return entry.path
    }),
  )

  const rows = outside.map((edit) => {
    const isFlagged = flaggedPaths.has(edit.path)
    const size = edit.deleted ? 'deleted' : `+${edit.added} -${edit.removed}`

    return { isFlagged, text: `- ${edit.path} (${size}${isFlagged ? ', flagged' : ''})` }
  })

  const ordered = [
    ...rows.filter((row) => {
      return row.isFlagged
    }),
    ...rows.filter((row) => {
      return !row.isFlagged
    }),
  ].map((row) => {
    return row.text
  })

  const hidden = ordered.length - LISTED_EDITS

  return [
    `Edits outside conflicts (${outside.length}):`,
    ...ordered.slice(0, LISTED_EDITS),
    ...(hidden > 0 ? [`… and ${hidden} more`] : []),
  ].join('\n')
}
