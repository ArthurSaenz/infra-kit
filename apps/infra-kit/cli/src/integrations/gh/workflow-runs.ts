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

interface DispatchWorkflowOptions {
  workflow: string
  ref: string
  /** Tuples, not a record: the flag order is part of the argv the tests pin. */
  inputs: [name: string, value: string][]
  cwd?: string
  /** Required: production delivery shows gh's output on purpose, the other sites hide it. */
  quiet: boolean
}

/** Starts a `workflow_dispatch` run. A gh failure passes through: each caller words its own advice. */
export const dispatchWorkflow = async (options: DispatchWorkflowOptions): Promise<void> => {
  const { workflow, ref, inputs, cwd, quiet } = options

  const flags = inputs.flatMap(([name, value]) => {
    return ['-f', `${name}=${value}`]
  })

  await $({ quiet, ...(cwd === undefined ? {} : { cwd }) })`gh workflow run ${workflow} --ref ${ref} ${flags}`
}

/** The environments a deploy workflow is running for now. Its `run-name` ends in `[<env>]`. */
export const listRunningDeployEnvs = async (workflow: string): Promise<string[]> => {
  const result = await $({
    quiet: true,
  })`gh run list --workflow=${workflow} --status=in_progress --json displayTitle`

  const runs = JSON.parse(result.stdout) as { displayTitle?: string }[]

  // For example `01 ⚙️ Deploy all [dev]`.
  return runs.flatMap((run) => {
    return /\[(?<env>[a-z0-9-]+)\]/.exec(run.displayTitle ?? '')?.groups?.env ?? []
  })
}
