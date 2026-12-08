import { $ } from 'zx'

import { OperationError } from 'src/lib/errors/operation-error'

const RUN_FIELDS = 'databaseId,displayTitle,status,conclusion,headSha,createdAt,url,attempt'

export interface WorkflowRun {
  databaseId: number
  displayTitle: string
  status: string
  /** gh answers `""` until the run completes. For a re-run, both fields describe the latest attempt. */
  conclusion: string
  headSha: string
  createdAt: string
  url: string
  attempt: number
}

/**
 * The latest `workflow_dispatch` runs of a workflow on a branch. A gh failure throws instead of
 * answering `[]`: callers decide "not dispatched yet" from this list, so an empty answer on error
 * would trigger a second deploy.
 */
export const listDispatchRuns = async (workflowFile: string, branch: string): Promise<WorkflowRun[]> => {
  try {
    const result =
      await $`gh run list --workflow ${workflowFile} --branch ${branch} --event workflow_dispatch --limit 50 --json ${RUN_FIELDS}`

    return JSON.parse(result.stdout) as WorkflowRun[]
  } catch (error: unknown) {
    throw new OperationError(error, {
      operation: `list ${workflowFile} runs on ${branch}`,
      remediation: `check 'gh run list --workflow ${workflowFile} --branch ${branch}' and gh auth`,
    })
  }
}
