import { z } from 'zod'

import { dispatchWorkflow } from 'src/integrations/gh'
import { commandEcho } from 'src/lib/command-echo'
import { createDeployFormProvider } from 'src/lib/deploy-form'
import { OperationError } from 'src/lib/errors/operation-error'
import { logger } from 'src/lib/logger'
import { pickEnv } from 'src/lib/prompts/env-picker'
import { refuseMissingArguments } from 'src/lib/prompts/refuse-missing-arguments'
import { confirmDeploy, resolveDeployBranch } from 'src/lib/release-deploy'
import { releaseLabelFromBranch } from 'src/lib/release-utils'
import {
  assertDeployable,
  deployableEnvs,
  readWorkflowEnvOptions,
  resolveProtectedEnvAccess,
  warnProtectedEnvDispatch,
} from 'src/lib/workflow-envs'
import { defineMcpTool, textContent } from 'src/types'

/** The workflow this command dispatches. Its own `environment` choices are the env list. */
const DEPLOY_ALL_WORKFLOW = 'deploy-all.yml'

interface GhReleaseDeployAllArgs {
  // Both used to be REQUIRED in the tool schema, and these comments used to say so. PR-1 relaxed them
  // to `.optional()` so an argument form could offer real values — `narrowsArgs` only lets a form add
  // a key round 1 omitted. The guard that replaced the required field is `whenHeadless` at the picker.
  /** Omitted on the CLI offers the open release PRs; omitted under `--agent` lists them as `choices`. */
  version?: string
  /** Omitted on the CLI offers this workflow's own environments; under `--agent` they are the `choices`. */
  env?: string
  skipTerraform?: boolean
  confirmedCommand?: boolean
}

// ONE provider instance for the tool definition and the agent-mode refusal, so an agent's `choices`
// are the form the schema describes: the open releases and this workflow's environments.
const deployAllForm = createDeployFormProvider({
  workflowFile: DEPLOY_ALL_WORKFLOW,
  fields: ['version', 'env'],
  toolName: 'gh-release-deploy-all',
})

/**
 * Deploy a release branch to an environment
 */
export const ghReleaseDeployAll = async (args: GhReleaseDeployAllArgs) => {
  const { version, env, skipTerraform, confirmedCommand } = args

  // Before either picker: the flags mirror the form's fields, so the first field the form would have
  // asked for is the flag named.
  await refuseMissingArguments({
    provider: deployAllForm,
    params: args,
    operation: 'launch deploy-all workflow',
    argument: (offered) => {
      return offered[0] ?? 'version'
    },
  })

  const selectedReleaseBranch = await resolveDeployBranch(version)

  const selectedVersion = releaseLabelFromBranch(selectedReleaseBranch)

  commandEcho.addOption('--version', selectedVersion)

  // The workflow's own `environment` choices, minus the ones this project may not reach. This is
  // what `infra-kit.json → environments` used to hand-maintain in five copies: the same list, minus
  // `prod`, written out by hand and drifted (travelist's copy offered `roman` and `eliran`, whom its own
  // deploy-all.yml does not accept). Derived here from the three things that actually decide it — what
  // the workflow declares, what is delivery-shaped, and what this project's `protectedEnvs` says.
  const protectedEnvAccess = await resolveProtectedEnvAccess()
  const envOptions = deployableEnvs(await readWorkflowEnvOptions(DEPLOY_ALL_WORKFLOW), protectedEnvAccess)

  let selectedEnv = ''

  if (env) {
    selectedEnv = env
  } else {
    commandEcho.setInteractive()

    selectedEnv = await pickEnv(envOptions, 'launch deploy-all workflow')
  }

  commandEcho.addOption('--env', selectedEnv)

  // The one client-side veto: `prod` is delivered, not deployed ad-hoc — unless this project's
  // `protectedEnvs` says otherwise. GitHub cannot enforce either rule for us (from its side
  // `-f environment=prod` is a valid choice), so both are ours. Note what is NOT vetoed: an env absent
  // from the local YAML still dispatches, because this read is of the working tree while the run targets
  // `--ref <branch>`, and GitHub validates the choice itself.
  assertDeployable(selectedEnv, 'launch deploy-all workflow', protectedEnvAccess)

  // Allowed, but the reason it was ever blocked does not stop being true — and unlike the local path,
  // nothing downstream re-checks this one: GitHub holds the credentials and no job declares
  // `environment:`. So the guidance the refusal used to carry is emitted here instead.
  warnProtectedEnvDispatch({ env: selectedEnv, branch: selectedReleaseBranch })

  const shouldSkipTerraform = skipTerraform ?? false

  if (shouldSkipTerraform) {
    commandEcho.addOption('--skip-terraform', true)
  }

  if (!(await confirmDeploy({ confirmedCommand, branch: selectedReleaseBranch, env: selectedEnv }))) {
    logger.info('Deployment cancelled')

    const structuredContent = {
      releaseBranch: selectedReleaseBranch,
      version: selectedVersion,
      environment: selectedEnv,
      skipTerraformDeploy: shouldSkipTerraform,
      success: false,
    }

    return {
      content: textContent(JSON.stringify(structuredContent, null, 2)),
      structuredContent,
    }
  }

  try {
    await dispatchWorkflow({
      workflow: 'deploy-all.yml',
      ref: selectedReleaseBranch,
      inputs: [
        ['environment', selectedEnv],
        ...(shouldSkipTerraform ? [['skip_terraform_deploy', 'true'] as [string, string]] : []),
      ],
      quiet: true,
    })

    logger.info(
      `Successfully launched deploy-all workflow_dispatch for release branch: ${selectedReleaseBranch} and environment: ${selectedEnv}`,
    )

    commandEcho.print()

    const structuredContent = {
      releaseBranch: selectedReleaseBranch,
      version: selectedVersion,
      environment: selectedEnv,
      skipTerraformDeploy: shouldSkipTerraform,
      success: true,
    }

    return {
      content: textContent(JSON.stringify(structuredContent, null, 2)),
      structuredContent,
    }
  } catch (error: unknown) {
    logger.error({ error }, '❌ Error launching workflow')

    throw new OperationError(error, {
      operation: 'launch deploy-all workflow',
      remediation: "check 'gh workflow list' and that deploy-all.yml exists on the target ref",
    })
  }
}

// MCP Tool Registration
export const ghReleaseDeployAllMcpTool = defineMcpTool({
  name: 'gh-release-deploy-all',
  // The first of the four live form providers. `fields` omits `services` because this tool has no
  // such argument — the two axes are the workflow FILE and the field set, and both differ across the
  // four tools (`gh-release-deploy-selected` reads a different workflow AND offers services; the
  // local pair offers no `version` at all).
  formProvider: deployAllForm,
  description:
    'Dispatch the deploy-all.yml GitHub Actions workflow to deploy every service from a release branch to the given environment. Fire-and-forget — returns once GitHub accepts the workflow_dispatch, NOT when the deployment finishes; watch the workflow run for completion status. Use gh-release-deploy-selected for a subset of services. Pass version="dev" to deploy from the dev branch instead of a release branch. Omit "version" or "env" and this server offers the human a form listing the real releases and the environments this workflow declares; a client that cannot render one gets a refusal naming the missing field, never a guess.',
  requiresHumanConfirm: true,
  inputSchema: {
    // `.optional()` is what makes the form possible, not a loosening of intent. `narrowsArgs` only
    // lets the form ADD a key that round 1 omitted (`argument-form.ts`), so a required field can
    // never be form-filled. The sentence these descriptions used to carry — "required for MCP
    // calls (interactive pickers are unavailable without a TTY)" — was true, and the guard that
    // replaced it is `whenHeadless` at the picker itself, not a required field here.
    version: z
      .string()
      .optional()
      .describe(
        'Accepts a release version (e.g. "1.2.5") OR a release name (e.g. "checkout-redesign") — resolves to the release/vX.Y.Z or release/<name> branch. Pass "dev" to deploy from the dev branch instead ("main" in a repo with "gitFlow": "main"). Omit it to be offered the open releases.',
      ),
    env: z
      .string()
      .optional()
      .describe(
        'Target environment name — must match an env this project may reach (e.g. "dev", "renana", "oriana"). Omit it to be offered the environments deploy-all.yml declares.',
      ),
    skipTerraform: z.boolean().optional().describe('Skip the terraform deployment stage.'),
    confirm: z
      .boolean()
      .optional()
      .describe('Set true to execute; omit for a dry-run gate that echoes the resolved action.'),
  },
  outputSchema: {
    releaseBranch: z.string().describe('The release branch that was deployed'),
    version: z.string().describe('The version that was deployed'),
    environment: z.string().describe('The environment deployed to'),
    skipTerraformDeploy: z.boolean().describe('Whether terraform deployment was skipped'),
    success: z.boolean().describe('Whether the deployment was successful'),
  },
  handler: ghReleaseDeployAll,
})
