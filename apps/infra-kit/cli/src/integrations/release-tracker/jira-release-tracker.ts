import {
  buildJiraVersionUrl,
  createJiraVersion,
  deliverJiraRelease,
  findVersionById,
  findVersionByName,
  getMyJiraPermissions,
  getProjectVersions,
  getVersionRelatedIssueCounts,
  loadJiraConfig,
  loadJiraConfigOptional,
  matchesJiraApiError,
  parseJiraVersionIdFromPrBody,
  removeJiraVersion,
  updateJiraVersion,
} from 'src/integrations/jira'
import type { JiraConfig, JiraVersion } from 'src/integrations/jira'

import type { ReleaseState, ReleaseTracker, ReleaseTrackerProvider, TrackedRelease } from './types'

// Renaming a version needs one of these two.
const RENAME_PERMISSIONS = ['ADMINISTER_PROJECTS', 'ADMINISTER']

const stateOf = (version: JiraVersion): ReleaseState => {
  if (version.released) return 'released'

  return version.archived ? 'archived' : 'open'
}

/** Jira's fix version as the port's release. Every jira function here is called at call time, never bound early. */
export const createJiraReleaseTracker = (config: JiraConfig): ReleaseTracker => {
  const toRelease = (version: JiraVersion): TrackedRelease => {
    return {
      id: String(version.id),
      name: version.name,
      description: version.description || null,
      plannedDate: version.releaseDate || null,
      state: stateOf(version),
      url: buildJiraVersionUrl(config, version),
    }
  }

  return {
    listReleases: async () => {
      return (await getProjectVersions(config)).map(toRelease)
    },

    findByName: async (name) => {
      const version = await findVersionByName(name, config)

      return version ? toRelease(version) : null
    },

    findById: async (id) => {
      const version = await findVersionById(id, config)

      return version ? toRelease(version) : null
    },

    create: async ({ name, description, plannedDate }) => {
      const { version } = await createJiraVersion(
        {
          name,
          projectId: config.projectId,
          description,
          released: false,
          archived: false,
          ...(plannedDate === undefined ? {} : { releaseDate: plannedDate }),
        },
        config,
      )

      if (!version) throw new Error(`Jira answered the create of "${name}" without a version`)

      return toRelease(version)
    },

    update: async (id, { name, description, plannedDate }) => {
      const { version } = await updateJiraVersion(
        {
          versionId: id,
          ...(name === undefined ? {} : { name }),
          ...(description === undefined ? {} : { description }),
          ...(plannedDate === undefined ? {} : { releaseDate: plannedDate }),
        },
        config,
      )

      if (!version) throw new Error(`Jira answered the update of version ${id} without a version`)

      return toRelease(version)
    },

    markDelivered: async (name) => {
      await deliverJiraRelease({ versionName: name }, config)
    },

    countLinkedIssues: async (id) => {
      const counts = await getVersionRelatedIssueCounts(id, config)

      return [
        { field: 'fixVersion', count: counts.issuesFixedCount },
        { field: 'affectsVersion', count: counts.issuesAffectedCount },
      ]
    },

    remove: async (id, { moveIssuesTo }) => {
      // One target, both fields: moving only the fix links would lose the affects links.
      await removeJiraVersion(
        { versionId: id, moveFixIssuesTo: moveIssuesTo, moveAffectedIssuesTo: moveIssuesTo },
        config,
      )
    },

    checkRenameAccess: async () => {
      const granted = await getMyJiraPermissions(config, RENAME_PERMISSIONS)

      if (Object.values(granted).some(Boolean)) return { allowed: true }

      return {
        allowed: false,
        reason: 'the Jira user has neither Administer Projects nor Administer Jira',
        remediation: 'ask a Jira admin for the Administer Projects permission on this project, then re-run',
      }
    },
  }
}

export const jiraReleaseTracker: ReleaseTrackerProvider = {
  connect: async () => {
    return createJiraReleaseTracker(await loadJiraConfig())
  },

  connectOptional: async () => {
    const config = await loadJiraConfigOptional()

    return config ? createJiraReleaseTracker(config) : null
  },

  findReleaseId: (text) => {
    return parseJiraVersionIdFromPrBody(text)
  },

  readFailure: (error) => {
    if (!matchesJiraApiError(error)) return null

    return {
      message: error.message,
      authHint: error.kind === 'auth' ? 'reissue the Atlassian API token and update JIRA_TOKEN' : null,
    }
  },

  setupHint: 'set JIRA_BASE_URL / JIRA_TOKEN / JIRA_PROJECT_ID / JIRA_EMAIL',
  credentialsHint: 'check JIRA_EMAIL / JIRA_TOKEN',
}
