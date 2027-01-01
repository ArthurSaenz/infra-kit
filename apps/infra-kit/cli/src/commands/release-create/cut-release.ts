import process from 'node:process'
import { $ } from 'zx'

import { createReleaseBranch, fetchOpenPRsByHead } from 'src/integrations/gh'
import { lsRemoteHead } from 'src/integrations/git/merge-refs'
import { buildJiraVersionUrl, createJiraVersion, findVersionByName, updateJiraVersion } from 'src/integrations/jira'
import type { JiraConfig, JiraVersion } from 'src/integrations/jira'
import { OperationError } from 'src/lib/errors/operation-error'
import { integrationBranchOf, resolveGitFlow } from 'src/lib/git-flow'
import { logger } from 'src/lib/logger'
import { displayLabel, formatBranchName, formatJiraName } from 'src/lib/release-id'
import type { ReleaseId } from 'src/lib/release-id'
import { getBaseBranch } from 'src/lib/release-type'
import type { ReleaseType } from 'src/lib/release-type'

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
