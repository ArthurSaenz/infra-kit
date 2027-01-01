import { $ } from 'zx'

import { getReleaseTracker } from 'src/integrations/release-tracker'
import { logger } from 'src/lib/logger'
import { parseBranchName } from 'src/lib/release-id'

import { collectKnownVersions } from './next-version'
import type { SemVer } from './next-version'

/**
 * Extract version-branch tokens from raw `git ls-remote` stdout. Each line is
 * `<sha>\t<ref>`; refs are routed through release-id's lenient
 * {@link parseBranchName} and only `kind: 'version'` ids are kept (named
 * `release/<name>` branches are irrelevant to `next`-bump math and are dropped).
 * Returns the no-`v` semver tokens (e.g. `1.2.3`) that
 * {@link collectKnownVersions} parses as versions. Pure — no I/O — so it is
 * unit-testable without the network.
 */
export const extractVersionBranches = (lsRemoteStdout: string): string[] => {
  return lsRemoteStdout
    .split('\n')
    .map((line) => {
      const tab = line.indexOf('\t')

      if (tab === -1) return null

      return parseBranchName(line.slice(tab + 1))
    })
    .filter((id): id is NonNullable<typeof id> => {
      return id !== null && id.kind === 'version'
    })
    .map((id) => {
      return id.raw
    })
}

// Quiet is scoped to the one invocation instead of toggling the global `$`. The save/restore form
// leaked nothing, but it still made `$.quiet` globally true for the duration of a network call, so
// anything else awaiting a `$` in that window was silenced by a flag it never set. `release-create`
// reaches this through both the wizard and any "next" token.
const parseRemoteRefs = async (): Promise<string[]> => {
  const result = await $({ quiet: true })`git ls-remote --heads origin 'release/v*'`

  return extractVersionBranches(result.stdout)
}

const fetchJiraVersionNames = async (): Promise<string[]> => {
  const tracker = await getReleaseTracker().connectOptional()

  if (!tracker) return []

  const releases = await tracker.listReleases()

  return releases.map(({ name }) => {
    return name
  })
}

/**
 * Load known release versions from the union of:
 * - remote release branches (`release/v*` on origin)
 * - Jira fix versions (when configured)
 *
 * Each source is queried in parallel; if either fails, we log a warning
 * and continue with the other so a transient outage doesn't block release
 * creation.
 */
export const loadExistingVersions = async (): Promise<SemVer[]> => {
  const [branchesResult, jiraResult] = await Promise.allSettled([parseRemoteRefs(), fetchJiraVersionNames()])

  if (branchesResult.status === 'rejected') {
    logger.warn({ err: branchesResult.reason }, 'Failed to list remote release branches; continuing without them')
  }

  if (jiraResult.status === 'rejected') {
    // `err`: pino renders an Error under any other key as `{}`.
    logger.warn({ err: jiraResult.reason }, 'Failed to fetch Jira versions; continuing without them')
  }

  return collectKnownVersions({
    remoteBranches: branchesResult.status === 'fulfilled' ? branchesResult.value : [],
    jiraVersions: jiraResult.status === 'fulfilled' ? jiraResult.value : [],
  })
}
