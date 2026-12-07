import { $ } from 'zx'

import { OperationError } from 'src/lib/errors/operation-error'
import { logger } from 'src/lib/logger'

import { FEATURE_PREFIX, toFeatureBranch } from './feature-branch'

export type FeatureBranchLocation = 'local' | 'remote'

export interface FeatureBranchRow {
  branch: string
  location: FeatureBranchLocation
  committedAt: Date
}

export interface FeatureBranchClassification {
  local: string[]
  remote: string[]
  missing: string[]
}

const LOCAL_REF_PREFIX = 'refs/heads/'
const REMOTE_REF_PREFIX = 'refs/remotes/origin/'
const ORIGIN_PREFIX = 'origin/'
const LOCAL_FEATURE_REFS = `${LOCAL_REF_PREFIX}${FEATURE_PREFIX}`
const REMOTE_FEATURE_REFS = `${REMOTE_REF_PREFIX}${FEATURE_PREFIX}`
const ROW_FORMAT = '--format=%(refname)%09%(committerdate:iso-strict)'
const UPSTREAM_FORMAT = '--format=%(upstream:short)'
const REFNAME_FORMAT = '--format=%(refname)'

/** `git fetch origin <branch>` exits non-zero when the remote has no such branch — the existence probe. */
export const fetchRemoteBranch = async (branch: string): Promise<boolean> => {
  const fetched = await $({ nothrow: true, quiet: true })`git fetch origin ${branch}`

  return fetched.exitCode === 0
}

export const hasLocalBranch = async (branch: string): Promise<boolean> => {
  const ref = await $({ nothrow: true, quiet: true })`git show-ref --verify --quiet refs/heads/${branch}`

  return ref.exitCode === 0
}

const parseRefLine = (line: string): FeatureBranchRow | null => {
  const [ref = '', date = ''] = line.split('\t')

  if (ref.startsWith(LOCAL_REF_PREFIX)) {
    return { branch: ref.slice(LOCAL_REF_PREFIX.length), location: 'local', committedAt: new Date(date) }
  }

  if (ref.startsWith(REMOTE_REF_PREFIX)) {
    return { branch: ref.slice(REMOTE_REF_PREFIX.length), location: 'remote', committedAt: new Date(date) }
  }

  return null
}

/**
 * Every `feature/*` branch, local or on origin, one row per branch (the local row wins), newest commit
 * first. No `--prune`: a fetch must never delete a remote-tracking ref someone's local branch still
 * tracks. A failed fetch (offline, auth) degrades to the cached remote refs.
 */
export const listFeatureBranches = async (): Promise<FeatureBranchRow[]> => {
  const fetched = await $({ nothrow: true, quiet: true })`git fetch origin`

  if (fetched.exitCode !== 0) {
    logger.warn('⚠️ Could not fetch origin; listing local and cached remote feature branches')
  }

  const refs = await $({ quiet: true })`git for-each-ref ${ROW_FORMAT} ${LOCAL_FEATURE_REFS} ${REMOTE_FEATURE_REFS}`

  const rows = new Map<string, FeatureBranchRow>()

  for (const line of refs.stdout.split('\n')) {
    const row = parseRefLine(line.trim())

    if (row && (row.location === 'local' || !rows.has(row.branch))) rows.set(row.branch, row)
  }

  return [...rows.values()].sort((a, b) => {
    return b.committedAt.getTime() - a.committedAt.getTime()
  })
}

/** A local branch is answered from refs alone, so opening it works offline. */
export const classifyFeatureBranches = async (branches: string[]): Promise<FeatureBranchClassification> => {
  const result: FeatureBranchClassification = { local: [], remote: [], missing: [] }

  for (const branch of branches) {
    if (await hasLocalBranch(branch)) {
      result.local.push(branch)
    } else if (await fetchRemoteBranch(branch)) {
      result.remote.push(branch)
    } else {
      result.missing.push(branch)
    }
  }

  return result
}

/**
 * The candidate branch a typed name means, ignoring case, so `Checkout V2` still finds
 * `feature/checkout-v2`; undefined when none matches.
 *
 * @throws When several candidates differ only in case: picking one would be a guess.
 */
export const resolveExistingFeatureBranch = (name: string, candidates: string[]): string | undefined => {
  const wanted = toFeatureBranch(name).toLowerCase()

  const matches = [...new Set(candidates)].filter((candidate) => {
    return candidate.toLowerCase() === wanted
  })

  if (matches.length > 1) {
    throw new OperationError(undefined, {
      operation: 'resolve feature branch',
      remediation: `pass the exact branch name: ${matches.join(' or ')}`,
      stderrExcerpt: `"${name}" matches ${matches.join(' and ')}, which differ only in case`,
    })
  }

  return matches[0]
}

/**
 * The refs (`feature/x` local, `origin/feature/x` remote) that equal `planned` ignoring case but differ
 * in case. macOS's case-insensitive filesystem cannot hold both as loose refs.
 */
export const findCaseCollision = (planned: string, refs: string[]): string[] => {
  const wanted = planned.toLowerCase()

  return refs.filter((ref) => {
    const branch = ref.startsWith(ORIGIN_PREFIX) ? ref.slice(ORIGIN_PREFIX.length) : ref

    return branch !== planned && branch.toLowerCase() === wanted
  })
}

/** The configured upstream (`origin/feature/x`), kept even when that remote branch is gone. */
export const readUpstream = async (branch: string): Promise<string | undefined> => {
  const upstream = await $({
    nothrow: true,
    quiet: true,
  })`git for-each-ref ${UPSTREAM_FORMAT} refs/heads/${branch}`

  const ref = upstream.exitCode === 0 ? upstream.stdout.trim() : ''

  return ref === '' ? undefined : ref
}

export interface FeatureRefs {
  /** Local `feature/*` branch names. */
  local: string[]
  /** `feature/*` branch names on origin, read live, not from the remote-tracking cache. */
  remote: string[]
}

/**
 * Both sides of every `feature/*` branch, unmerged, so a caller can tell a local-only branch from one
 * also on origin and spot names that differ only in case.
 *
 * @throws When origin cannot be asked: every decision built on this needs origin's current answer.
 */
export const readFeatureRefs = async (): Promise<FeatureRefs> => {
  const remoteHeads = await $({ nothrow: true, quiet: true })`git ls-remote --heads origin`

  if (remoteHeads.exitCode !== 0) {
    throw new OperationError(undefined, {
      operation: 'read feature branches on origin',
      remediation: 'check the network and your access to origin, then re-run',
      stderrExcerpt: remoteHeads.stderr.trim() || 'git ls-remote --heads origin failed',
    })
  }

  const localHeads = await $({ quiet: true })`git for-each-ref ${REFNAME_FORMAT} ${LOCAL_FEATURE_REFS}`

  const remote = remoteHeads.stdout
    .split('\n')
    .map((line) => {
      return line.split('\t')[1]?.trim() ?? ''
    })
    .filter((ref) => {
      return ref.startsWith(`${LOCAL_REF_PREFIX}${FEATURE_PREFIX}`)
    })
    .map((ref) => {
      return ref.slice(LOCAL_REF_PREFIX.length)
    })

  const local = localHeads.stdout
    .split('\n')
    .map((ref) => {
      return ref.trim().slice(LOCAL_REF_PREFIX.length)
    })
    .filter(Boolean)

  return { local, remote }
}
