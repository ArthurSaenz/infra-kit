import process from 'node:process'
import { $ } from 'zx'

import { createReleaseBranch, fetchOpenPRsByHead } from 'src/integrations/gh'
import {
  buildJiraVersionUrl,
  createJiraVersion,
  findVersionByName,
  getProjectVersions,
  loadJiraConfigOptional,
  updateJiraVersion,
} from 'src/integrations/jira'
import type { JiraConfig, JiraVersion } from 'src/integrations/jira'
import { OperationError } from 'src/lib/errors/operation-error'
import { PRODUCTION_BRANCH, integrationBranchOf, resolveGitFlow } from 'src/lib/git-flow'
import type { GitFlow } from 'src/lib/git-flow'
import { lsRemoteHead } from 'src/lib/git-utils/merge-refs'
import { logger } from 'src/lib/logger'
// Type-only cross-layer import: src/lib/prompts/types.ts is intentionally a
// zero-import leaf so it can be imported from any layer (including this one)
// without creating a cycle.
import type { BranchPickerItem } from 'src/lib/prompts/types'
import { displayLabel, formatBranchName, formatJiraName, parseBranchName, parseReleaseRef } from 'src/lib/release-id'
import type { ReleaseId } from 'src/lib/release-id'

export type ReleaseType = 'regular' | 'hotfix'

/**
 * The one home of the base↔type mapping, per git flow: `getBaseBranch` reads it forward,
 * `releaseTypeFromBase` reads it backward, so the two directions cannot drift apart. The `main`
 * flow has no hotfix: with every release based on `main`, a hotfix could not be told apart from a
 * regular release by the branch it merges into, and the base is what classifies a release PR.
 */
const BASE_BRANCH_BY_TYPE: Record<GitFlow, Partial<Record<ReleaseType, string>>> = {
  dev: { regular: 'dev', hotfix: PRODUCTION_BRANCH },
  main: { regular: PRODUCTION_BRANCH },
}

/**
 * The release types the flow supports, in picker order.
 *
 * @example
 * releaseTypesOf('main') // => ['regular']
 */
export const releaseTypesOf = (flow: GitFlow): ReleaseType[] => {
  return Object.keys(BASE_BRANCH_BY_TYPE[flow]) as ReleaseType[]
}

/**
 * Get the base branch for a release type: in the `dev` flow regular releases branch from/to dev and
 * hotfixes from/to main; in the `main` flow every release is regular and based on main.
 *
 * @throws When the flow has no such type — a hotfix in the `main` flow.
 */
export const getBaseBranch = (type: ReleaseType, flow: GitFlow): string => {
  const base = BASE_BRANCH_BY_TYPE[flow][type]

  if (base === undefined) {
    throw new OperationError(undefined, {
      operation: `use a ${type} release`,
      remediation: `this repo sets "gitFlow": "${flow}" in infra-kit.json, which has only ${releaseTypesOf(flow).join(' and ')} releases — create it as a regular release`,
    })
  }

  return base
}

/**
 * Classify a PR by the branch it will actually merge into — the fact, where the title is only a
 * label (`detectReleaseType`). `null` for a base outside the flow's release set: discovery is
 * base-constrained so it treats that as impossible, while a caller that fetched by head has no
 * such constraint and must refuse rather than guess.
 */
export const releaseTypeFromBase = (base: string, flow: GitFlow): ReleaseType | null => {
  const entry = Object.entries(BASE_BRANCH_BY_TYPE[flow]).find(([, branch]) => {
    return branch === base
  })

  return entry ? (entry[0] as ReleaseType) : null
}

/**
 * The body of a release PR: the Jira fix-version link, then the description when there is one.
 *
 * Single home for a rule that was written out twice, byte for byte — once where the PR is opened
 * and once where its description is edited. Two copies of a format string drift silently, and the
 * drift only shows up as a PR whose body no longer matches what the other command would write.
 */
export const buildReleasePrBody = (jiraVersionUrl: string, description?: string): string => {
  return (description ?? '').trim() !== '' ? `${jiraVersionUrl}\n\n${description}` : `${jiraVersionUrl} \n`
}

/**
 * The Jira fix-version id embedded in a release PR body by {@link buildReleasePrBody}, or `null`.
 *
 * CRLF is normalised first because GitHub may rewrite line endings of a body edited in the web UI.
 */
export const parseJiraVersionIdFromPrBody = (body: string): string | null => {
  const normalized = body.replaceAll('\r\n', '\n').trim()

  return /\/versions\/(\d+)\//.exec(normalized)?.[1] ?? null
}

export interface ReleaseCreationResult {
  version: string
  type: ReleaseType
  branchName: string
  prUrl: string
  jiraVersionUrl: string
  /** What the Jira fix version carries after the call — its echo, not the request — or `null`. */
  releaseDate: string | null
}

/**
 * Put the operator's checkout on a freshly fetched base branch and report the SHA it landed
 * on, so the caller can prove that checkout is still the verified one when it finally mutates.
 *
 * `--ff-only` on the pull: without it a base branch that has drifted locally is *merged*
 * rather than refused, which writes a merge commit onto `dev`/`main` in the operator's own
 * checkout and cuts the release from a commit nobody reviewed. Refusing is the safe half of
 * that trade — the cost of a false refusal is one `git pull --rebase`, the cost of a false
 * proceed is a release branch rooted in an accidental merge.
 */
// Quiet is scoped per invocation rather than set on the global `$`. The old form assigned
// `$.quiet = true` and cleared it only after the last successful statement, so any throw in
// between left every later `$` call in the process silent — including the ones whose stderr the
// failure report is built from.
export const prepareGitForRelease = async (type: ReleaseType = 'regular'): Promise<string> => {
  const baseBranch = getBaseBranch(type, await resolveGitFlow())
  const git = $({ quiet: true })

  await git`git fetch origin`
  await git`git switch ${baseBranch}`

  try {
    await git`git pull --ff-only origin ${baseBranch}`
  } catch (error) {
    // `nothrow`, because this probe exists only to enrich the refusal. If it fails in turn —
    // `origin/<base>` missing, a broken remote — throwing from here would replace an accurate
    // "your base branch has diverged" with an unrelated error about counting commits.
    const counts = await $({
      quiet: true,
      nothrow: true,
    })`git rev-list --left-right --count origin/${baseBranch}...${baseBranch}`

    const [behind = '?', ahead = '?'] = counts.exitCode === 0 ? counts.stdout.trim().split(/\s+/) : []
    const diverged = ahead !== '0' || behind !== '0'

    // The excerpt is attached ONLY when the branches really have diverged. `buildMessage` gives an
    // explicit `stderrExcerpt` priority over the cause, so an unconditional one would overwrite
    // git's own text on every OTHER `--ff-only` failure — auth, network, a branch with no upstream —
    // and print "local dev is 0 commit(s) ahead and 0 behind" next to advice about diverging. Left
    // off, `extractStderr` walks to the zx error and reports what git actually said.
    throw new OperationError(error, {
      operation: `fast-forward ${baseBranch} onto origin/${baseBranch}`,
      remediation: diverged
        ? `your local ${baseBranch} has diverged — rebase or reset it to origin/${baseBranch}, then retry`
        : `check your access to origin and that ${baseBranch} tracks it, then retry`,
      ...(diverged
        ? { stderrExcerpt: `local ${baseBranch} is ${ahead} commit(s) ahead and ${behind} behind origin/${baseBranch}` }
        : {}),
    })
  }

  return (await git`git rev-parse HEAD`).stdout.trim()
}

/**
 * Put the operator's checkout on the integration branch (`dev`, or `main` under `"gitFlow": "main"`)
 * once a `release create` run is over, whatever the release type and whether it succeeded.
 *
 * A hotfix is cut from `main`, but day-to-day work continues on the integration branch. Never
 * throws: it runs from a `finally`, where a throw would replace the run's own error, so a refused
 * switch is reported as a warning carrying git's reason.
 */
export const returnToIntegrationBranch = async (): Promise<void> => {
  let branch: string

  try {
    branch = integrationBranchOf(await resolveGitFlow())
  } catch (error) {
    logger.warn(`Could not resolve the integration branch after the release: ${String(error)}`)

    return
  }

  const switched = await $({ quiet: true, nothrow: true })`git switch ${branch}`

  if (switched.exitCode !== 0) {
    logger.warn(`Could not switch back to ${branch} after the release: ${switched.stderr.trim()}`)
  }
}

interface CreateSingleReleaseArgs {
  id: ReleaseId
  jiraConfig: JiraConfig
  description?: string
  /** Planned production date (`yyyy-mm-dd`), written to the Jira fix version. */
  releaseDate?: string
  type?: ReleaseType
  /** The base-branch SHA from {@link prepareGitForRelease}, forwarded to the branch cut. */
  baseSha: string
}

interface EnsureJiraVersionArgs {
  versionName: string
  jiraConfig: JiraConfig
  description?: string
  releaseDate?: string
}

/**
 * Return the project's fix version named `versionName`, creating it only if it is absent.
 *
 * Idempotent on purpose. `createJiraVersion` POSTs unconditionally and Jira answers a
 * duplicate name with a 4xx, so the unconditional create made a *retry* impossible: the
 * version outlives any later git failure, and the next attempt at the same release dies on
 * the leftover rather than on whatever actually went wrong. Reusing it costs one lookup — the
 * same `getProjectVersions` call this module already makes elsewhere — and keeps the older
 * invariant that a release PR never exists without its fix version.
 */
// Reuse is deliberately not silent about two things:
//
// - A differing description is written through. The PR body is composed from the description
//   passed to THIS call, so a bare reuse would leave the PR and the fix version disagreeing
//   permanently, with nothing to indicate which one is current.
// - A differing release date is written through for the same reason: the confirm summary the
//   human approved shows the date, so Jira has to end up matching it. An ABSENT date never clears
//   one — creating must not be a way to erase.
// - A released or archived version is refused rather than reused. Re-cutting a release whose
//   version was already delivered is a plausible mistake, and quietly attaching a new branch
//   to a closed version would misreport the delivered scope.
const ensureJiraVersion = async (args: EnsureJiraVersionArgs): Promise<JiraVersion> => {
  const { versionName, jiraConfig, description, releaseDate } = args
  const existing = await findVersionByName(versionName, jiraConfig)

  if (!existing) {
    const created = await createJiraVersion(
      {
        name: versionName,
        projectId: jiraConfig.projectId,
        description: description || '',
        released: false,
        archived: false,
        ...(releaseDate === undefined ? {} : { releaseDate }),
      },
      jiraConfig,
    )

    return created.version!
  }

  if (existing.released || existing.archived) {
    throw new OperationError(undefined, {
      operation: `reuse Jira fix version "${versionName}"`,
      remediation: 'pick a different version, or un-release it in Jira first',
      stderrExcerpt: `fix version "${versionName}" is already ${existing.released ? 'released' : 'archived'}`,
    })
  }

  const wanted = description || ''

  const changes = {
    ...(wanted !== '' && wanted !== (existing.description ?? '') ? { description: wanted } : {}),
    ...(releaseDate !== undefined && releaseDate !== (existing.releaseDate ?? '') ? { releaseDate } : {}),
  }

  if (Object.keys(changes).length === 0) return existing

  const updated = await updateJiraVersion({ versionId: existing.id, ...changes }, jiraConfig)

  // The date is read back from the PUT echo, not taken from the request, because it is reported to
  // the caller (`ReleaseCreationResult.releaseDate`) and Jira may normalise it. Nothing reports the
  // description from here — the PR body is built from the request — so it stays as sent.
  return {
    ...existing,
    ...changes,
    ...(changes.releaseDate === undefined ? {} : { releaseDate: updated.version.releaseDate }),
  }
}

/**
 * Create a single release by creating both Jira version and GitHub release branch
 */
export const createSingleRelease = async (args: CreateSingleReleaseArgs): Promise<ReleaseCreationResult> => {
  const { id, jiraConfig, description, releaseDate, type = 'regular', baseSha } = args
  // 1. Ensure the Jira version exists (mandatory). For versioned releases this is
  // "v1.2.3" (byte-identical to before); for named releases it is "<name>".
  const versionName = formatJiraName(id)

  // Before the first write. Without it a release that already has a branch on origin got its live
  // Jira description and date overwritten by `ensureJiraVersion`'s reuse, then a rejected push, and a
  // cleanup that could not tell "our push landed" from "it was already there" — and advised deleting it.
  const branchName = formatBranchName(id)

  if ((await lsRemoteHead(process.cwd(), branchName)) !== null) {
    // The two ways a branch can already be there need opposite advice, and only the PR tells them
    // apart. `null` = gh could not answer; then neither is claimed.
    const openPRs = await fetchOpenPRsByHead(branchName).catch(() => {
      return null
    })

    const liveRelease = openPRs !== null && openPRs.length > 0
    const leftover = openPRs !== null && openPRs.length === 0

    const leftoverAdvice = `a previous run left it without a PR — open one with \`gh pr create --head ${branchName}\`, or remove it (\`git push origin --delete ${branchName}\`, \`git branch -D ${branchName}\`) and re-run`

    const unknownAdvice = `check \`gh pr list --head ${branchName}\`: with an open PR it is a live release (\`infra-kit release edit\`); without one, ${leftoverAdvice}`

    if (liveRelease) {
      throw new OperationError(undefined, {
        operation: `create release branch ${branchName}`,
        stderrExcerpt: `${branchName} is a live release: open PR #${openPRs[0]?.number}`,
        remediation: 'change it with `infra-kit release edit`, or pick another version',
      })
    }

    throw new OperationError(undefined, {
      operation: `create release branch ${branchName}`,
      stderrExcerpt: `${branchName} already exists on origin`,
      remediation: leftover ? leftoverAdvice : unknownAdvice,
    })
  }

  const jiraVersion = await ensureJiraVersion({
    versionName,
    jiraConfig,
    description,
    ...(releaseDate === undefined ? {} : { releaseDate }),
  })

  const jiraVersionUrl = buildJiraVersionUrl(jiraConfig, jiraVersion)

  // 2. Create GitHub release branch
  const releaseInfo = await createReleaseBranch({ id, jiraVersionUrl, type, description, baseSha })

  return {
    version: displayLabel(id),
    type,
    branchName: releaseInfo.branchName,
    prUrl: releaseInfo.prUrl,
    jiraVersionUrl,
    releaseDate: jiraVersion.releaseDate || null,
  }
}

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

/**
 * Detect release type from PR title.
 * PRs titled "Hotfix v..." are hotfix, everything else is regular.
 */
export const detectReleaseType = (title: string): ReleaseType => {
  return title.toLowerCase().startsWith('hotfix') ? 'hotfix' : 'regular'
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
