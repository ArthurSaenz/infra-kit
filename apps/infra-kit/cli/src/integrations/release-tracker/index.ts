import { jiraReleaseTracker } from './jira-release-tracker'
import type { ReleaseTrackerProvider } from './types'

export type {
  LinkedIssueCount,
  NewRelease,
  ReleaseChanges,
  ReleaseState,
  ReleaseTracker,
  ReleaseTrackerProvider,
  RenameAccess,
  TrackedRelease,
  TrackerFailure,
} from './types'

/** The one place that picks the release tracker. Jira is the only one today. */
export const getReleaseTracker = (): ReleaseTrackerProvider => {
  return jiraReleaseTracker
}
