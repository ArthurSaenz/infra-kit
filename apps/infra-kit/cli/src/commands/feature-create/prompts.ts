import input from '@inquirer/input'
import select from '@inquirer/select'

import { withEscape } from 'src/lib/prompts/escapable-context'
import { buildFeatureBranchName } from 'src/lib/worktrees'

/** An answer that names no branch is re-asked here, not refused after the prompt closed. */
const validateName = (value: string): string | true => {
  try {
    buildFeatureBranchName({ name: value })

    return true
  } catch (error) {
    return (error as Error).message
  }
}

export const promptFeatureName = async (): Promise<string> => {
  return withEscape(
    (context) => {
      return input(
        {
          message: 'Feature name (a leading ticket key such as ABC-123 is kept as typed):',
          required: true,
          validate: validateName,
        },
        context,
      )
    },
    { whenHeadless: { refuse: 'name' } },
  )
}

/** The TTY base choice: the default, or an open release. Asked only when a release is open. */
export const promptFeatureBase = async (releaseBranches: string[], defaultBase: string): Promise<string> => {
  if (releaseBranches.length === 0) return defaultBase

  return withEscape(
    (context) => {
      return select<string>(
        {
          message: 'Base branch:',
          default: defaultBase,
          choices: [defaultBase, ...releaseBranches].map((branch) => {
            return { name: branch, value: branch }
          }),
        },
        context,
      )
    },
    { whenHeadless: { value: defaultBase } },
  )
}
