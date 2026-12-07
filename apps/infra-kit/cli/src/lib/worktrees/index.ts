export { defaultFeatureBase, planNewFeatureBranch, resolveFeatureBase } from './feature-base'
export { FEATURE_PREFIX, toFeatureBranch } from './feature-branch'
export { buildFeatureBranchName, slug } from './feature-branch-name'
export {
  classifyFeatureBranches,
  findCaseCollision,
  listFeatureBranches,
  readFeatureRefs,
  readUpstream,
  resolveExistingFeatureBranch,
} from './feature-branch-refs'
export type {
  FeatureBranchClassification,
  FeatureBranchLocation,
  FeatureBranchRow,
  FeatureRefs,
} from './feature-branch-refs'
export { logRemovalResults } from './log-removal-results'
export { toRemovalToolResult } from './removal-tool-result'
export type { RemovalStructuredContent } from './removal-tool-result'
export { removeReleaseWorktreeIfPresent } from './remove-release-worktree'
export type { RemoveReleaseWorktreeMessages } from './remove-release-worktree'
export { removeWorktrees } from './remove-worktrees'
export type { RemoveWorktreesArgs, RemoveWorktreesResult, WorktreeRemovalFailure } from './remove-worktrees'
