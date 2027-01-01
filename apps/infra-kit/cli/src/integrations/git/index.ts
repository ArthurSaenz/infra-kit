export {
  checkoutNewBranch,
  countDivergence,
  createBranchFromOrigin,
  fastForwardCheckedOut,
  fastForwardElsewhere,
  pullFastForward,
  pushWithUpstream,
  readCheckedOutBranch,
  readDivergence,
  readUpstreamRef,
  switchBranch,
  tryDeleteLocalBranch,
  tryPushWithUpstream,
  trySwitchBranch,
} from './branches'
export type { FastForwardRefusal } from './branches'
export {
  commitTree,
  createEmptyCommit,
  grepTrackedFiles,
  hasCommitSigning,
  readCommitLog,
  readHeadSha,
} from './commits'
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
  checkoutDetached,
  commitUnattended,
  listUnmergedPaths,
  mergeAndCommit,
  readFileAtCommit,
  stageFile,
  startMerge,
} from './merging'
export {
  deleteRef,
  fetchOrigin,
  fetchOriginBranch,
  fetchOriginOrThrow,
  fetchOriginPruned,
  fetchRefspec,
  hasLocalBranch,
  hasOriginBranchEndingIn,
  hasValidBranchName,
  listDatedRefs,
  listOriginBranchLines,
  listRefs,
  probeOriginBranch,
  readOriginDefaultBranch,
  readOriginHeads,
  readUpstream,
  showFile,
} from './refs'
export type { DatedRef } from './refs'
export { hasSubmodules, probeIgnored, readGitCommonDir, verifyInsideRepo, verifyOriginExists } from './repo'
export { runGit, shortSha, splitNul } from './run-git'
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
export {
  addTrackingWorktree,
  addWorktree,
  createWorktreesRoot,
  pruneWorktrees,
  readWorktreeStatus,
  removeWorktree,
} from './worktree-ops'
