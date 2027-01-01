/**
 * What the release commands need from the tool that tracks releases. No type here names a concrete tracker:
 * a second one implements these interfaces beside the first, and `getReleaseTracker` picks between them.
 */

export type ReleaseState = 'open' | 'released' | 'archived'

export interface TrackedRelease {
  /** Opaque. It must be the id that appears in `url`, because a PR body links the release by URL. */
  id: string
  name: string
  description: string | null
  /** `yyyy-mm-dd` */
  plannedDate: string | null
  state: ReleaseState
  url: string
}

export interface NewRelease {
  name: string
  description: string
  plannedDate?: string
}

/** An absent field is untouched; `plannedDate: null` clears it. */
export interface ReleaseChanges {
  name?: string
  description?: string
  plannedDate?: string | null
}

/** How many issues refer to a release through one field. */
export interface LinkedIssueCount {
  field: string
  count: number
}

export type RenameAccess = { allowed: true } | { allowed: false; reason: string; remediation: string }

export interface ReleaseTracker {
  listReleases: () => Promise<TrackedRelease[]>
  findByName: (name: string) => Promise<TrackedRelease | null>
  findById: (id: string) => Promise<TrackedRelease | null>
  create: (release: NewRelease) => Promise<TrackedRelease>
  update: (id: string, changes: ReleaseChanges) => Promise<TrackedRelease>
  /** Marks the release as shipped today. Rejects when no release has this name. */
  markDelivered: (name: string) => Promise<void>
  /** One row per way an issue can refer to a release, always in the same order. */
  countLinkedIssues: (id: string) => Promise<LinkedIssueCount[]>
  /** Deletes the release. With `moveIssuesTo`, every link moves to that release first. */
  remove: (id: string, options: { moveIssuesTo?: string }) => Promise<void>
  checkRenameAccess: () => Promise<RenameAccess>
}

export interface TrackerFailure {
  message: string
  /** What to do about rejected credentials; `null` when they were not the cause. */
  authHint: string | null
}

export interface ReleaseTrackerProvider {
  /** Throws an error that names each missing setting. */
  connect: () => Promise<ReleaseTracker>
  /** Warns and returns `null` when the tracker is not configured. */
  connectOptional: () => Promise<ReleaseTracker | null>
  /** The id of the release a PR body links to, or `null`. */
  findReleaseId: (text: string) => string | null
  /** `null` when the error did not come from the tracker. */
  readFailure: (error: unknown) => TrackerFailure | null
  /** How to configure the tracker, to put inside a sentence. */
  setupHint: string
  /** What to check when reads keep failing, to put inside a sentence. */
  credentialsHint: string
}
