import { $ } from 'zx'

import { OperationError } from 'src/lib/errors/operation-error'

/**
 * Resolve a ref to a commit sha, or `null` when it does not exist.
 *
 * Callers must run this BEFORE {@link hasAncestorCommit} on any ref that might be gone:
 * `git merge-base --is-ancestor` exits 128 on an unknown ref, which is a fatal,
 * not a boolean — so a release branch deleted on origin between the PR listing
 * and the fetch would abort the whole run instead of failing that one branch.
 */
export const revParseVerify = async (cwd: string, ref: string): Promise<string | null> => {
  const commitish = `${ref}^{commit}`

  try {
    const result = await $({ cwd, quiet: true })`git rev-parse --verify --quiet ${commitish}`

    return result.stdout.trim() || null
  } catch {
    return null
  }
}

/**
 * Whether `ancestor` is already contained in `descendant`.
 *
 * This is the idempotency probe for the whole command: when `origin/dev` is
 * already an ancestor of `origin/<branch>`, that branch needs no merge, no
 * checkout, and no refspec. It is also what makes a re-run after a partially
 * rejected push safe rather than duplicative.
 *
 * Exit 0 = contained, exit 1 = not. Anything else (notably 128 on an unknown
 * ref) is a programming error at the call site, so it propagates rather than
 * being flattened into `false` — a silent `false` would re-merge a branch that
 * was already done.
 */
export const hasAncestorCommit = async (cwd: string, ancestor: string, descendant: string): Promise<boolean> => {
  try {
    await $({ cwd, quiet: true })`git merge-base --is-ancestor ${ancestor} ${descendant}`

    return true
  } catch (error) {
    const exitCode = (error as { exitCode?: number }).exitCode

    if (exitCode === 1) return false

    throw new OperationError(error, {
      operation: `test whether ${ancestor} is contained in ${descendant}`,
      remediation: 'both refs must exist — verify them with rev-parse first',
    })
  }
}

/**
 * Fetch `origin`'s branches into `origin/<b>`. Explicit refspecs, because a `--single-branch`
 * clone's configured refspec covers one branch only: `git fetch origin dev` there updates
 * `FETCH_HEAD` and leaves `origin/dev` stale.
 */
export const fetchOriginBranches = async (cwd: string, branches: string[]): Promise<void> => {
  const refspecs = branches.map((branch) => {
    return `+refs/heads/${branch}:refs/remotes/origin/${branch}`
  })

  await $({ cwd, quiet: true })`git fetch -q origin ${refspecs}`
}

export interface MergeTreeResult {
  tree: string
  conflicts: string[]
}

/**
 * `git merge-tree --write-tree` merges in the object store only — no checkout, no index — so a
 * merge can be rehearsed or built without touching the operator's working tree. Exit 1 is
 * "conflicts", not a failure: the first stdout line is still the (conflicted) tree, the rest are
 * the paths.
 */
export const mergeTree = async (cwd: string, ours: string, theirs: string): Promise<MergeTreeResult> => {
  const result = await $({
    cwd,
    quiet: true,
    nothrow: true,
  })`git merge-tree --write-tree --name-only --no-messages ${ours} ${theirs}`

  if (result.exitCode !== 0 && result.exitCode !== 1) {
    throw new OperationError(new Error(result.stderr), {
      operation: `rehearse merging ${theirs} into ${ours}`,
      remediation: 'git merge-tree --write-tree needs git >= 2.38; check `git --version` and that both refs exist',
    })
  }

  const [tree = '', ...paths] = result.stdout.trim().split('\n')

  return { tree, conflicts: result.exitCode === 1 ? [...new Set(paths.filter(Boolean))] : [] }
}

/** The sha `origin` currently holds for a branch, or `null` when it has none. */
export const lsRemoteHead = async (cwd: string, branch: string): Promise<string | null> => {
  // The full ref, not `--heads <branch>`: that form tail-matches, so `backup/release/v1.2.5` answered
  // for `release/v1.2.5`.
  const ref = `refs/heads/${branch}`
  const result = await $({ cwd, quiet: true })`git ls-remote origin ${ref}`
  const line = result.stdout.trim().split('\n')[0]

  return line ? (line.split(/\s+/)[0] ?? null) : null
}

export interface AtomicPushRef {
  branch: string
  sha: string
}

export interface AtomicPushResult {
  /** Refspecs exactly as handed to git — printed before the push so the transcript names what was in flight. */
  refspecs: string[]
  pushed: boolean
  /** Raw stderr on failure, for the report to quote rather than paraphrase. */
  stderr?: string
}

/**
 * Push every merge in one all-or-nothing `git push --atomic`.
 *
 * Atomicity is the whole point: a per-branch loop leaves 2^N possible outcomes
 * on a failure, and reconstructing which branches landed means inspecting every
 * remote by hand. With `--atomic`, one non-fast-forwardable ref leaves *every*
 * ref unchanged on origin.
 *
 * Deliberately never forced. No `--force`, no `--force-with-lease`, no `+`
 * refspec: each ref stays individually fast-forward-checked, so a teammate's
 * push landing between the plan and the apply loses safely — the push is
 * rejected and nothing is overwritten. A rejection here is a correct outcome,
 * not a bug to route around.
 */
export const pushAtomic = async (cwd: string, refs: AtomicPushRef[]): Promise<AtomicPushResult> => {
  const refspecs = refs.map((ref) => {
    return `${ref.sha}:refs/heads/${ref.branch}`
  })

  if (refspecs.length === 0) {
    return { refspecs, pushed: false }
  }

  try {
    await $({ cwd, quiet: true })`git push --atomic origin ${refspecs}`

    return { refspecs, pushed: true }
  } catch (error) {
    return {
      refspecs,
      pushed: false,
      stderr: (error as { stderr?: string }).stderr,
    }
  }
}

export interface LeaseDeleteResult {
  deleted: boolean
  /** Raw stderr on a refused delete, for the report to quote rather than paraphrase. */
  stderr?: string
}

/**
 * Delete a branch on `origin` only while it still points at `expectedSha`.
 *
 * The lease turns "someone pushed to the old branch after we copied it" into a refused delete
 * instead of silently dropping their commits. A stale lease is a correct outcome, so it is
 * returned as `deleted: false` rather than thrown.
 */
export const deleteRemoteBranchWithLease = async (
  cwd: string,
  branch: string,
  expectedSha: string,
): Promise<LeaseDeleteResult> => {
  const lease = `--force-with-lease=refs/heads/${branch}:${expectedSha}`

  try {
    await $({ cwd, quiet: true })`git push origin --delete ${lease} ${branch}`

    return { deleted: true }
  } catch (error) {
    return { deleted: false, stderr: (error as { stderr?: string }).stderr }
  }
}
