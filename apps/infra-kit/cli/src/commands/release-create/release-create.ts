import confirm from '@inquirer/confirm'
import input from '@inquirer/input'
import select from '@inquirer/select'
import { z } from 'zod'

import { createReleaseFormProvider } from 'src/commands/release-create/release-form'
import { loadJiraConfig } from 'src/integrations/jira'
// Imported from the leaf module, not the `src/integrations/jira` barrel, and deliberately so:
// `matchesJiraApiError` is a pure `instanceof` guard with no I/O. Tests mock that barrel to stub NETWORK
// calls, and a partial mock drops every export it does not name — so a barrel import both broke
// those tests and, worse, would have silently sent a mocked run down the wrong branch.
import { matchesJiraApiError } from 'src/integrations/jira/jira-api-error'
import { agentMode, hasAgentMode } from 'src/lib/agent-mode'
import { commandEcho, confirmOrExit } from 'src/lib/command-echo'
import { OperationError } from 'src/lib/errors/operation-error'
import { StructuredRefusalError } from 'src/lib/errors/structured-refusal-error'
import { integrationBranchOf, resolveGitFlow } from 'src/lib/git-flow'
import { assertBaseBranchSwitchable, assertCleanCheckout, assertManagementContext } from 'src/lib/git-guard'
import { logger } from 'src/lib/logger'
import { withEscape } from 'src/lib/prompts/escapable-context'
import { refuseMissingArguments } from 'src/lib/prompts/refuse-missing-arguments'
import { isoDateSchema, validateOptionalIsoDate } from 'src/lib/release-date'
import { InvalidReleaseNameError, displayLabel, validateName } from 'src/lib/release-id'
import { getBaseBranch, releaseTypesOf } from 'src/lib/release-type'
import type { ReleaseType } from 'src/lib/release-type'
import {
  NoPriorVersionsError,
  formatReleaseSpec,
  hasNextToken,
  loadExistingVersions,
  parseVersion,
  resolveReleaseEntries,
  suggestNextVersion,
} from 'src/lib/version-utils'
import type { ReleaseEntry, ReleaseInput, SemVer } from 'src/lib/version-utils'
import { defineMcpTool, textContent } from 'src/types'
import type { RequiredConfirmedOptionArg } from 'src/types'

import { createSingleRelease, prepareGitForRelease, returnToIntegrationBranch } from './cut-release'
import type { ReleaseCreationResult } from './cut-release'

interface ReleaseCreateArgs extends RequiredConfirmedOptionArg {
  releases?: ReleaseInput[]
}

const VERSION_PROMPT_HINT = '"1.2.5" or "next"'

const resolveOrExit = (entries: ReleaseInput[], known: SemVer[]): ReleaseEntry[] => {
  try {
    return resolveReleaseEntries(entries, known)
  } catch (err) {
    if (err instanceof NoPriorVersionsError) {
      throw new OperationError(err, {
        operation: 'resolve release version',
        remediation: 'pass an explicit version (e.g. "1.2.5") instead of "next" when there are no prior versions',
      })
    }

    if (err instanceof InvalidReleaseNameError) {
      throw new OperationError(err, {
        operation: 'validate release name',
        remediation:
          'use a kebab-case name like "checkout-redesign" (lowercase, digits, single hyphens, not a reserved word)',
      })
    }

    throw err
  }
}

/** Exported for test only — the empty-answer fallback below is observable no other way. */
export const promptForVersionInput = async (running: SemVer[], type: ReleaseType): Promise<string> => {
  const suggestion = suggestNextVersion(running, type)
  const defaultHint = suggestion ? ` [${suggestion}]` : ''

  // The suggestion stays in the MESSAGE and is applied by the empty-answer fallback below —
  // deliberately not inquirer's `default:`, which prefills the editable buffer and would change
  // both what the user sees and what an empty submit returns.
  const versionAnswer = (
    await withEscape(
      (context) => {
        return input({ message: `  Version (e.g. ${VERSION_PROMPT_HINT})${defaultHint}: ` }, context)
      },
      { whenHeadless: 'refuse' },
    )
  ).trim()

  const versionInput = versionAnswer === '' ? (suggestion ?? '') : versionAnswer

  // Thrown, never `process.exit`: the caller's `finally` blocks and the top-level exit path must run.
  if (versionInput === '') {
    throw new OperationError(undefined, {
      operation: 'read the release version',
      remediation: `type a version such as ${VERSION_PROMPT_HINT}, or pass --release <spec>`,
    })
  }

  return versionInput
}

const promptForNameInput = async (): Promise<string> => {
  const name = (
    await withEscape(
      (context) => {
        return input({ message: '  Name (kebab-case, e.g. "checkout-redesign"): ' }, context)
      },
      { whenHeadless: 'refuse' },
    )
  ).trim()

  if (name === '') {
    throw new OperationError(undefined, {
      operation: 'read the release name',
      remediation: 'type a kebab-case name such as "checkout-redesign", or pass --release <spec>',
    })
  }

  try {
    validateName(name)
  } catch (err) {
    throw new OperationError(err, {
      operation: `use "${name}" as a release name`,
      stderrExcerpt: err instanceof Error ? err.message : String(err),
    })
  }

  return name
}

/**
 * Inquirer re-asks on a string answer, so the validator's message IS the re-ask; empty is the skip.
 * Exported for test only — the validate callback is observable no other way.
 */
export const promptForReleaseDateInput = async (): Promise<string> => {
  return (
    await withEscape(
      (context) => {
        return input(
          {
            message: '  Release date (yyyy-mm-dd, optional, press Enter to skip): ',
            validate: validateOptionalIsoDate,
          },
          context,
        )
      },
      { whenHeadless: 'refuse' },
    )
  ).trim()
}

// Every prompt in this wizard (and the two input helpers above) refuses when headless, and refusing is
// the only honest outcome: there is no safe default for "which release", so answering would cut a
// branch nobody chose. An elicitation-capable client never gets here (the form supplies `releases`);
// one that cannot render a form is refused by `collectEntries` before any prompt. These sites carried
// the stronger claim while `releases` was required — `headless-policy-guards.test.ts` keeps that ledger.
const promptForReleasesInteractive = async (ensureKnown: () => Promise<SemVer[]>): Promise<ReleaseEntry[]> => {
  commandEcho.setInteractive()

  let baseKnown: SemVer[] | null = null
  const running: SemVer[] = []

  const ensureRunning = async (): Promise<SemVer[]> => {
    if (baseKnown === null) {
      baseKnown = await ensureKnown()
      running.push(...baseKnown)
    }

    return running
  }

  const entries: ReleaseEntry[] = []
  let addAnother = true

  while (addAnother) {
    const ordinal = entries.length + 1

    const kind = await withEscape(
      (context) => {
        return select<'version' | 'name'>(
          {
            message: `Release #${ordinal} — version or name?`,
            choices: [
              { name: 'version (semver / next)', value: 'version' },
              { name: 'name (free-form)', value: 'name' },
            ],
            default: 'version',
          },
          context,
        )
      },
      { whenHeadless: 'refuse' },
    )

    const types = releaseTypesOf(await resolveGitFlow())

    // A flow with one release type (`main`) has nothing to choose.
    const type =
      types.length === 1
        ? (types[0] as ReleaseType)
        : await withEscape(
            (context) => {
              return select<ReleaseType>(
                {
                  message: `Release #${ordinal} — select type:`,
                  choices: types.map((value) => {
                    return { name: value, value }
                  }),
                  default: 'regular',
                },
                context,
              )
            },
            { whenHeadless: 'refuse' },
          )

    let resolved: ReleaseEntry

    if (kind === 'name') {
      const name = await promptForNameInput()

      resolved = resolveOrExit([{ name, type }], [])[0] as ReleaseEntry
    } else {
      // Versions may need prior versions for "next"; load lazily.
      const versionInput = await promptForVersionInput(await ensureRunning(), type)

      resolved = resolveOrExit([{ version: versionInput, type }], running)[0] as ReleaseEntry

      if (resolved.id.kind === 'version') {
        running.push(parseVersion(`v${resolved.id.raw}`))
      }
    }

    const description = (
      await withEscape(
        (context) => {
          return input({ message: '  Description (optional, press Enter to skip): ' }, context)
        },
        { whenHeadless: 'refuse' },
      )
    ).trim()

    const releaseDate = await promptForReleaseDateInput()

    entries.push({
      ...resolved,
      ...(description !== '' ? { description } : {}),
      ...(releaseDate !== '' ? { releaseDate } : {}),
    })

    addAnother = await withEscape(
      (context) => {
        return confirm({ message: 'Add another release?', default: false }, context)
      },
      { whenHeadless: 'refuse' },
    )
  }

  return entries
}

const formatReleaseSummary = (entry: ReleaseEntry): string => {
  const label = entry.id.kind === 'version' ? `v${entry.id.raw}` : entry.id.name
  const parts = [label, entry.type]

  if (entry.description) parts.push(entry.description)
  // This is the text the human approves, so the date Jira will end up with has to be in it.
  if (entry.releaseDate) parts.push(`ships ${entry.releaseDate}`)

  return parts.join(' · ')
}

const echoReleases = (entries: ReleaseEntry[]): void => {
  // Every entry — versions, "next" (resolved to a concrete version), and named
  // releases alike — echoes through the single --release flag. formatReleaseSpec
  // produces a spec that parseReleaseSpec parses back into the same entry.
  for (const entry of entries) {
    commandEcho.addOption('--release', formatReleaseSpec(entry))
  }
}

interface FailedRelease {
  version: string
  error: string
}

const collectEntries = async (
  inputReleases: ReleaseInput[] | undefined,
  ensureKnown: () => Promise<SemVer[]>,
): Promise<ReleaseEntry[]> => {
  if (inputReleases && inputReleases.length > 0) {
    const known = hasNextToken(inputReleases) ? await ensureKnown() : []
    const resolved = resolveOrExit(inputReleases, known)

    echoReleases(resolved)

    return resolved
  }

  // An agent that omits `releases` is refused with `choices` by `refuseMissingArguments` above; landing
  // here headless means the provider judged the arguments unformable (or the empty gate was confirmed),
  // and the refusal has to say so — the wizard below would otherwise hit its first `'refuse'` site
  // nameless.
  if (hasAgentMode()) {
    throw new StructuredRefusalError(
      { status: 'argument_required', argument: 'release', agentMode: agentMode.source },
      2,
      {
        operation: 'create release',
        remediation:
          'pass "releases" explicitly, or call from a client that can render the argument form (omit "releases" and the human is asked)',
        stderrExcerpt: 'no releases provided and no human to ask',
      },
    )
  }

  const interactive = await promptForReleasesInteractive(ensureKnown)

  echoReleases(interactive)

  return interactive
}

/**
 * Reject a batch that mixes regular and hotfix releases.
 *
 * No longer a technical limit: `prepareGitForRelease` runs per entry, so a mixed
 * batch would switch to each release's own base and work. It is kept because the
 * confirmation prompt summarises the batch as one thing — an operator approving
 * "these releases" should not be silently agreeing to cut some off `dev` and
 * others off `main`. Splitting the invocation makes that choice explicit.
 *
 * Exported for unit testing without running the side-effecting handler.
 */
export const assertHomogeneousReleaseType = (entries: ReleaseEntry[]): void => {
  const types = new Set(
    entries.map((entry) => {
      return entry.type
    }),
  )

  if (types.size > 1) {
    throw new OperationError(undefined, {
      operation: 'create release',
      remediation: 'create regular and hotfix releases in separate invocations',
      stderrExcerpt: 'mixed regular and hotfix releases in one batch are not supported',
    })
  }
}

const confirmReleases = async (entries: ReleaseEntry[], confirmedCommand: boolean): Promise<void> => {
  const summary = entries.map(formatReleaseSummary).join('\n  - ')

  await confirmOrExit(confirmedCommand, `Create the following ${entries.length} release(s)?\n  - ${summary}\n`)

  commandEcho.addOption('--yes', true)
}

interface ExecuteOneArgs {
  entry: ReleaseEntry
  jiraConfig: Awaited<ReturnType<typeof loadJiraConfig>>
}

const executeOne = async (
  args: ExecuteOneArgs,
): Promise<{ result?: ReleaseCreationResult; failure?: FailedRelease }> => {
  const { entry, jiraConfig } = args
  const label = displayLabel(entry.id)
  const prTitleLabel = entry.id.kind === 'version' ? `v${entry.id.raw}` : entry.id.name

  try {
    // Re-asserted per entry, and deliberately inside this `try`. The batch guard ran once,
    // before a confirmation prompt and before every preceding entry's Jira and GitHub round
    // trips, so by the time entry k>1 reaches here its evidence of a clean tree is minutes
    // old. Inside the `try` so a refusal is recorded as this entry's failure and the batch
    // still reports the releases that already succeeded.
    await assertCleanCheckout({ operation: `create release ${prTitleLabel}` })

    const baseSha = await prepareGitForRelease(entry.type)

    const result = await createSingleRelease({
      id: entry.id,
      jiraConfig,
      description: entry.description,
      ...(entry.releaseDate === undefined ? {} : { releaseDate: entry.releaseDate }),
      type: entry.type,
      baseSha,
    })

    logger.info(`✅ Successfully created release: ${prTitleLabel} (${entry.type})`)
    logger.info(`🔗  GitHub PR: ${result.prUrl}`)
    logger.info(`🔗  Jira Version: ${result.jiraVersionUrl}\n`)

    return { result }
  } catch (error) {
    // `stderrExcerpt` explicitly, because OperationError would otherwise drop the reason entirely:
    // `extractStderr` walks the cause chain for `.stderr`/`.stderrExcerpt` and never falls back to
    // `cause.message`, so a JiraApiError — which has neither — rendered as nothing but the generic
    // remediation below. A dead token used to advise "verify the version or name is unique", which
    // sent operators to check two things that were both fine.
    const jiraFailure = matchesJiraApiError(error) ? error : undefined

    // A refusal raised with its own next step keeps it: the generic advice below would replace the one
    // sentence that says what to do about THIS failure (see the existing-branch refusal).
    const ownRemediation = error instanceof OperationError ? error.remediation : undefined

    const fallbackRemediation =
      jiraFailure?.kind === 'auth'
        ? 'reissue the Atlassian API token and update JIRA_TOKEN'
        : 'verify the version or name is unique and the base branch is clean'

    const err = new OperationError(error, {
      operation: `create release ${prTitleLabel} (${entry.type})`,
      remediation: ownRemediation ?? fallbackRemediation,
      stderrExcerpt: jiraFailure?.message,
    })

    logger.error(`❌ ${err.message}\n`)

    return { failure: { version: label, error: err.message } }
  }
}

const logFinalSummary = (total: number, successCount: number, failureCount: number): void => {
  if (successCount === total) {
    logger.info(`✅ All ${total} release branch(es) were created successfully.`)
  } else if (successCount > 0) {
    logger.warn(`⚠️  ${successCount} of ${total} release branches were created successfully.`)
    logger.warn(`❌  ${failureCount} release(s) failed.`)
  } else {
    logger.error(`❌ All ${total} release branch(es) failed to create.`)
  }
}

/**
 * Create one or more release branches. Each release carries its own type
 * (regular/hotfix) and optional Jira description. All entries in a single
 * invocation must share the same type — regular and hotfix releases branch off
 * different bases (dev vs main), so mixed batches are rejected and must be
 * created separately.
 */
// ONE provider instance for the tool definition and the agent-mode refusal, so an agent's `choices`
// are the form the schema describes.
const releaseForm = createReleaseFormProvider()

export const releaseCreate = async (args: ReleaseCreateArgs) => {
  const { releases: inputReleases, confirmedCommand } = args

  // First statement, matching `release deliver`. Both legs are base-agnostic, so neither
  // needs the entries the wizard is about to collect — and refusing here means an operator in
  // a linked worktree, or with a dirty tree, is told before they type a version, a type and a
  // description rather than after.
  await assertManagementContext({ operation: 'create release' })

  // Before the wizard: an agent / `--json` run without `--release` gets the form (type, version hint,
  // description) as `choices`. All four fields fold into the one `--release <spec>` flag.
  await refuseMissingArguments({
    provider: releaseForm,
    params: args,
    operation: 'create release',
    argument: 'release',
  })

  const jiraConfig = await loadJiraConfig()

  let known: SemVer[] | null = null

  const ensureKnown = async (): Promise<SemVer[]> => {
    if (known === null) known = await loadExistingVersions()

    return known
  }

  const entries = await collectEntries(inputReleases, ensureKnown)

  if (entries.length === 0) {
    throw new OperationError(undefined, {
      operation: 'create release',
      remediation: 'pass at least one entry in "releases" (e.g. [{ version: "1.2.5", type: "regular" }])',
      stderrExcerpt: 'no releases provided',
    })
  }

  assertHomogeneousReleaseType(entries)

  // The earliest point at which the base branch is knowable: it is derived from the entries,
  // and the entries are what the wizard above produces. Still ahead of the confirmation
  // prompt and of every mutation, which is the property that matters — a base branch held by
  // a linked worktree would otherwise surface as a raw `git switch` failure in the middle of
  // a batch, relabelled with advice about version uniqueness.
  const flow = await resolveGitFlow()
  const base = getBaseBranch((entries[0] as ReleaseEntry).type, flow)
  const integrationBranch = integrationBranchOf(flow)

  await assertBaseBranchSwitchable({ operation: 'create release', base })

  // A hotfix run ends on the integration branch, not on its `main` base, so that branch has to be
  // reachable too — checked here, before the confirm, rather than found out after the releases exist.
  if (integrationBranch !== base) {
    await assertBaseBranchSwitchable({ operation: 'create release', base: integrationBranch })
  }

  await confirmReleases(entries, Boolean(confirmedCommand))

  const created: ReleaseCreationResult[] = []
  const failed: FailedRelease[] = []

  // Once for the whole run and in a `finally`: an entry that fails before its branch is cut (a
  // refused pull, an existing branch, a Jira error) still leaves the checkout on its base branch.
  try {
    for (const entry of entries) {
      const { result, failure } = await executeOne({ entry, jiraConfig })

      if (result) created.push(result)
      if (failure) failed.push(failure)
    }
  } finally {
    await returnToIntegrationBranch()
  }

  logFinalSummary(entries.length, created.length, failed.length)

  commandEcho.print()

  const structuredContent = {
    createdBranches: created.map((r) => {
      return r.branchName
    }),
    successCount: created.length,
    failureCount: failed.length,
    releases: created,
    failedReleases: failed,
  }

  return {
    content: textContent(JSON.stringify(structuredContent, null, 2)),
    structuredContent,
  }
}

// MCP Tool Registration
export const releaseCreateMcpTool = defineMcpTool({
  name: 'release-create',
  requiresHumanConfirm: true,
  formProvider: releaseForm,
  description:
    'Create one or more releases in a single call. Each entry in "releases" carries EITHER a "version" (semver or the literal token "next") OR a "name" (free-form kebab-case identifier) — exactly one is required and they are mutually exclusive. Each entry also has its own type (regular|hotfix, default regular) and optional description; all entries in one call must share the same type — mixed regular+hotfix batches are rejected (create them in separate invocations). For each release this tool switches to the appropriate base branch (dev for regular, main for hotfix; main for every release in a repo with "gitFlow": "main", which has no hotfix type), cuts the release branch (release/v<semver> for versions, release/<name> for names), opens a GitHub release PR, and creates the matching Jira fix version (v<semver> for versions, <name> for names). When the run ends — any release type, success or failure — the checkout is switched to the integration branch (dev, or main under \"gitFlow\": \"main\"). The literal token "next" auto-increments from the union of remote release branches and Jira fix versions (regular bumps minor + resets patch; hotfix bumps patch on the highest minor); multiple "next" tokens advance sequentially. Named releases never auto-bump and "next" is version-only. Must be run from the main repository checkout (not a linked worktree) on the matching base branch with a clean working tree. Omit "releases" and this server offers the human a form for ONE release (type, version/next/name, description); the accepted form feeds the confirm gate. A client that cannot render a form gets a gate with no releases — confirming it is refused, never guessed. Pass "releases" explicitly for a batch or when the human already named the release. Continues on per-release failure and reports successes/failures.',
  inputSchema: {
    releases: z
      .array(
        z
          .object({
            version: z
              .string()
              .optional()
              .describe(
                'Version to create (e.g., "1.2.5") or the literal token "next" for auto-increment. Mutually exclusive with "name".',
              ),
            name: z
              .string()
              .optional()
              .describe(
                'Free-form kebab-case release name (e.g., "checkout-redesign"). Mutually exclusive with "version". Named releases never auto-bump.',
              ),
            type: z
              .enum(['regular', 'hotfix'])
              .optional()
              .default('regular')
              .describe('Release type: "regular" (branches off dev) or "hotfix" (branches off main).'),
            description: z.string().optional().describe('Optional description for the Jira version.'),
            releaseDate: isoDateSchema
              .optional()
              .describe(
                'Optional planned production date, yyyy-mm-dd. Written to the Jira fix version as its release date; "release deliver" overwrites it with the actual date. Rides in the CLI spec as "<token>@yyyy-mm-dd".',
              ),
          })
          .refine(
            (entry) => {
              return (entry.version === undefined) !== (entry.name === undefined)
            },
            {
              message: 'Each release entry must have exactly one of "version" or "name" (they are mutually exclusive).',
            },
          )
          .transform((entry): ReleaseInput => {
            const optional = {
              ...(entry.description ? { description: entry.description } : {}),
              ...(entry.releaseDate === undefined ? {} : { releaseDate: entry.releaseDate }),
            }

            return entry.name !== undefined
              ? { name: entry.name, type: entry.type, ...optional }
              : { version: entry.version as string, type: entry.type, ...optional }
          }),
      )
      .min(1)
      .describe(
        'One or more releases to create. Each entry has exactly one of "version" or "name", plus its own type and optional description. Optional over MCP: omit it to have the human fill one release from a form.',
      )
      .optional(),
    confirm: z
      .boolean()
      .optional()
      .describe('Set true to execute; omit for a dry-run gate that echoes the resolved action.'),
  },
  outputSchema: {
    createdBranches: z.array(z.string()).describe('List of created release branch names'),
    successCount: z.number().describe('Number of releases created successfully'),
    failureCount: z.number().describe('Number of releases that failed'),
    releases: z
      .array(
        z.object({
          version: z.string().describe('Version number'),
          type: z.enum(['regular', 'hotfix']).describe('Release type'),
          branchName: z.string().describe('Release branch name'),
          prUrl: z.string().describe('GitHub PR URL'),
          jiraVersionUrl: z.string().describe('Jira version URL'),
          releaseDate: z
            .string()
            .nullable()
            .describe('The release date the Jira fix version now carries (yyyy-mm-dd), or null when it has none'),
        }),
      )
      .describe('Detailed information for each created release with URLs'),
    failedReleases: z
      .array(
        z.object({
          version: z.string().describe('Version number that failed'),
          error: z.string().describe('Error message'),
        }),
      )
      .describe('List of releases that failed with error messages'),
  },
  handler: releaseCreate,
})
