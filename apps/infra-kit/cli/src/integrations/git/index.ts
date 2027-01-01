export {
  branchExists,
  deleteLocalBranch,
  deleteRemoteBranch,
  getCurrentBranch,
  getCurrentWorktrees,
  getMainRepoRoot,
  getProjectRoot,
  getRepoName,
  getWorkingTreeStatus,
  hasCleanWorkingTree,
  liesInsideLinkedWorktree,
  listWorktrees,
  moveWorktree,
  renameLocalBranch,
  setUpstream,
} from './git-utils'
export type { WorktreeEntry } from './git-utils'
export {
  deleteRemoteBranchWithLease,
  fetchOriginBranches,
  hasAncestorCommit,
  lsRemoteHead,
  mergeTree,
  pushAtomic,
  revParseVerify,
} from './merge-refs'
export type { AtomicPushRef, AtomicPushResult, MergeTreeResult } from './merge-refs'
export {
  assertPristineWorktree,
  branchSlug,
  hasMergeInProgress,
  hasOperationInProgress,
  resetScratchWorktree,
  resolutionWorktreePath,
  scratchWorktreePath,
  withScratchWorktree,
} from './scratch-worktree'
export type { ScratchWorktree } from './scratch-worktree'
