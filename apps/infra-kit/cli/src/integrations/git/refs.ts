import { $ } from 'zx'

const LS_REMOTE_NO_MATCH = 2

/** The branch `origin/HEAD` points at, or `null` when the clone records none. */
export const readOriginDefaultBranch = async (): Promise<string | null> => {
  const head = await $({ nothrow: true, quiet: true })`git symbolic-ref --quiet --short refs/remotes/origin/HEAD`
  const branch = head.exitCode === 0 ? head.stdout.trim().replace(/^origin\//, '') : ''

  return branch === '' ? null : branch
}

/** `unknown` means origin could not be asked, which is not the same as `absent`. */
export type OriginBranchProbe = { state: 'present' | 'absent' } | { state: 'unknown'; stderr: string }

/** Asks origin itself, by the full ref: a bare `dev` pattern also matches any `*\/dev` branch. */
export const probeOriginBranch = async (branch: string): Promise<OriginBranchProbe> => {
  const probe = await $({ nothrow: true, quiet: true })`git ls-remote --exit-code origin refs/heads/${branch}`

  if (probe.exitCode === 0) return { state: 'present' }
  if (probe.exitCode === LS_REMOTE_NO_MATCH) return { state: 'absent' }

  return { state: 'unknown', stderr: probe.stderr.trim() }
}

export const hasValidBranchName = async (branch: string): Promise<boolean> => {
  const check = await $({ nothrow: true, quiet: true })`git check-ref-format --branch ${branch}`

  return check.exitCode === 0
}

export const hasLocalBranch = async (branch: string): Promise<boolean> => {
  const ref = await $({ nothrow: true, quiet: true })`git show-ref --verify --quiet refs/heads/${branch}`

  return ref.exitCode === 0
}

/** Fetches one branch. `false` when origin has no such branch, or could not be reached. */
export const fetchOriginBranch = async (branch: string): Promise<boolean> => {
  const fetched = await $({ nothrow: true, quiet: true })`git fetch origin ${branch}`

  return fetched.exitCode === 0
}

/** Fetches every branch, without `--prune`. `false` when origin could not be reached. */
export const fetchOrigin = async (): Promise<boolean> => {
  const fetched = await $({ nothrow: true, quiet: true })`git fetch origin`

  return fetched.exitCode === 0
}

/** The configured upstream (`origin/feature/x`), kept even when that remote branch is gone. */
export const readUpstream = async (branch: string): Promise<string | undefined> => {
  const format = '--format=%(upstream:short)'
  const upstream = await $({ nothrow: true, quiet: true })`git for-each-ref ${format} refs/heads/${branch}`
  const ref = upstream.exitCode === 0 ? upstream.stdout.trim() : ''

  return ref === '' ? undefined : ref
}

const nonEmptyLines = (stdout: string): string[] => {
  return stdout
    .split('\n')
    .map((line) => {
      return line.trim()
    })
    .filter(Boolean)
}

/** Full names of the refs under `prefix`, e.g. `refs/heads/feature/`. */
export const listRefs = async (prefix: string): Promise<string[]> => {
  const format = '--format=%(refname)'
  const refs = await $({ quiet: true })`git for-each-ref ${format} ${prefix}`

  return nonEmptyLines(refs.stdout)
}

export interface DatedRef {
  /** The full name, e.g. `refs/remotes/origin/feature/x`. */
  ref: string
  committedAt: Date
}

/** The refs under either prefix, each with the date of its last commit. */
export const listDatedRefs = async (first: string, second: string): Promise<DatedRef[]> => {
  const format = '--format=%(refname)%09%(committerdate:iso-strict)'
  const refs = await $({ quiet: true })`git for-each-ref ${format} ${first} ${second}`

  return nonEmptyLines(refs.stdout).map((line) => {
    const [ref = '', date = ''] = line.split('\t')

    return { ref, committedAt: new Date(date) }
  })
}

/** `<sha>\t<ref>` lines of the branches on origin that match `pattern`. */
export const listOriginBranchLines = async (pattern: string): Promise<string> => {
  const result = await $({ quiet: true })`git ls-remote --heads origin ${pattern}`

  return result.stdout
}

export type OriginHeads = { refs: string[] } | { stderr: string }

/** Full ref names of every branch on origin, read live; `stderr` when origin could not be asked. */
export const readOriginHeads = async (): Promise<OriginHeads> => {
  const heads = await $({ nothrow: true, quiet: true })`git ls-remote --heads origin`

  if (heads.exitCode !== 0) return { stderr: heads.stderr.trim() }

  return {
    refs: nonEmptyLines(heads.stdout).map((line) => {
      return line.split('\t')[1]?.trim() ?? ''
    }),
  }
}

/** A file's content at a ref, or `null` when git cannot show it. */
export const showFile = async (cwd: string, ref: string, file: string): Promise<string | null> => {
  const object = `${ref}:${file}`
  const shown = await $({ quiet: true, nothrow: true })`git -C ${cwd} show ${object}`

  return shown.exitCode === 0 ? shown.stdout : null
}

/** Fetches every branch and rejects when origin could not be reached. */
export const fetchOriginOrThrow = async (): Promise<void> => {
  await $({ quiet: true })`git fetch origin`
}

/** Fetches one refspec in `cwd`. Without a destination no ref is written, only the objects arrive. */
export const fetchRefspec = async (cwd: string, refspec: string): Promise<void> => {
  await $({ cwd, quiet: true })`git fetch origin ${refspec}`
}

export const deleteRef = async (cwd: string, ref: string): Promise<void> => {
  await $({ cwd, quiet: true })`git update-ref -d ${ref}`
}

/** Whether origin lists a branch whose name ends in `branch`; `null` when it could not be asked. */
export const hasOriginBranchEndingIn = async (branch: string): Promise<boolean | null> => {
  const refs = await $({ quiet: true, nothrow: true })`git ls-remote --heads origin ${branch}`

  return refs.exitCode === 0 ? refs.stdout.trim().length > 0 : null
}

/** Fetches every branch and drops the tracking refs of branches that are gone from origin. */
export const fetchOriginPruned = async (cwd: string): Promise<void> => {
  await $({ cwd, quiet: true })`git fetch origin --prune`
}
