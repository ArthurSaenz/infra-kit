import select from '@inquirer/select'
import { z } from 'zod'
import { $ } from 'zx'

import { getCurrentWorktrees } from 'src/integrations/git'
import { agentMode } from 'src/lib/agent-mode'
import { StructuredRefusalError } from 'src/lib/errors/structured-refusal-error'
import { withEscape } from 'src/lib/prompts/escapable-context'
import { shellLine } from 'src/lib/shell-quote'
import {
  FEATURE_PREFIX,
  classifyFeatureBranches,
  listFeatureBranches,
  readUpstream,
  resolveExistingFeatureBranch,
  toFeatureBranch,
} from 'src/lib/worktrees'
import type { FeatureBranchRow } from 'src/lib/worktrees'
import type { ArgumentFormProvider } from 'src/types'

import { OPERATION } from './operation'

export type WorktreeKind = 'release' | 'feature'

/** `local` / `remote`: where the existing branch was found. `worktrees add` never cuts a branch. */
export type FeatureBranchSource = 'local' | 'remote'

/** `new` stays in the wire enum so the output schema keeps its shape; it is no longer emitted. */
export const FEATURE_BRANCH_SOURCES = ['new', 'local', 'remote'] as const

export interface FeatureWorktreePlan {
  branch: string
  /** The branch's upstream ref, or `''` when it has none. */
  base: string
  source: FeatureBranchSource
}

/** The headless choice list is capped: an enum of hundreds of branches is no question to ask a human. */
const MAX_CHOICES = 30

/** The interactive "which kind" question; only asked when no flag chose already. */
export const promptWorktreeKind = async (): Promise<WorktreeKind> => {
  return withEscape(
    (context) => {
      return select<WorktreeKind>(
        {
          message: 'What kind of worktree?',
          choices: [
            { name: 'Release — worktrees for open release branches', value: 'release' },
            { name: 'Feature — an existing feature/* branch', value: 'feature' },
          ],
        },
        context,
      )
    },
    { whenHeadless: { value: 'release' } },
  )
}

/** Every `feature/*` branch, local or on origin, that no worktree has checked out; newest first. */
export const listOpenableFeatureBranches = async (): Promise<FeatureBranchRow[]> => {
  const [rows, checkedOut] = await Promise.all([listFeatureBranches(), getCurrentWorktrees('feature')])

  return rows.filter((row) => {
    return !checkedOut.includes(row.branch)
  })
}

const UNITS: [number, string][] = [
  [365 * 24 * 3600, 'y'],
  [30 * 24 * 3600, 'mo'],
  [24 * 3600, 'd'],
  [3600, 'h'],
  [60, 'm'],
]

/** A short age such as `3d` or `5h`, for the picker label. */
export const formatAge = (date: Date, now: Date = new Date()): string => {
  const seconds = Math.max(0, Math.floor((now.getTime() - date.getTime()) / 1000))

  for (const [size, unit] of UNITS) {
    if (seconds >= size) return `${Math.floor(seconds / size)}${unit}`
  }

  return 'now'
}

export const featurePickerLabel = (row: FeatureBranchRow, now?: Date): string => {
  return `${row.branch} · ${row.location} · ${formatAge(row.committedAt, now)}`
}

/**
 * The headless form for a bare `--feature`: it only wraps the list the caller already fetched, so it
 * never touches the network (the provider contract forbids blocking).
 */
export const createFeatureBranchForm = (rows: FeatureBranchRow[]): ArgumentFormProvider => {
  return {
    message: 'Pick the feature branches to open',
    canRenderForm: (params) => {
      return (params as { feature?: unknown } | null)?.feature === ''
    },
    buildRequestedSchema: async () => {
      const names = rows.slice(0, MAX_CHOICES).map((row) => {
        return row.branch
      })

      const [first, ...rest] = names

      if (first === undefined) return null

      const choices = z.enum([first, ...rest])

      return z.object({
        feature:
          rows.length > MAX_CHOICES
            ? choices.describe(`newest ${MAX_CHOICES} of ${rows.length} openable branches`)
            : choices,
      })
    },
    toArgs: (content, params) => {
      return typeof content.feature === 'string'
        ? { ...(params as Record<string, unknown>), feature: content.feature }
        : null
    },
  }
}

const typedName = (name: string): string => {
  return name.trim().replace(/^feature\//, '')
}

const refuseMissing = (missing: string[]): never => {
  const create = missing.map((name) => {
    return ['feature', 'create', typedName(name)]
  })

  throw new StructuredRefusalError(
    { status: 'refused', reason: 'feature_branch_missing', missing, create, agentMode: agentMode.source },
    2,
    {
      operation: OPERATION,
      remediation: `worktrees add opens existing branches only; create each first: ${create
        .map((argv) => {
          return `\`infra-kit ${shellLine(argv)}\``
        })
        .join(', ')}`,
      // The origin side comes from cached refs when the fetch failed, so "missing" can mean "unreachable".
      stderrExcerpt: `no local or origin branch for: ${missing.join(', ')} (if origin was unreachable, its branches were not listed)`,
    },
  )
}

/**
 * Resolve the typed names against the existing branches (case-insensitively) and classify each as
 * local or remote. A local branch needs no network, so it opens offline. Any missing name refuses the
 * WHOLE run before anything is written.
 */
export const planFeatureWorktrees = async (names: string[]): Promise<FeatureWorktreePlan[]> => {
  const known = (await listFeatureBranches()).map((row) => {
    return row.branch
  })

  const branches = [
    ...new Set(
      names.map((name) => {
        return resolveExistingFeatureBranch(name, known) ?? toFeatureBranch(name)
      }),
    ),
  ]

  const { local, remote, missing } = await classifyFeatureBranches(branches)

  if (missing.length > 0) refuseMissing(missing)

  const plans: FeatureWorktreePlan[] = []

  for (const branch of branches) {
    if (local.includes(branch)) {
      plans.push({ branch, base: (await readUpstream(branch)) ?? '', source: 'local' })
    } else if (remote.includes(branch)) {
      // `addFeatureWorktree` checks a remote branch out with `--track`, so origin/<b> becomes its upstream.
      plans.push({ branch, base: `origin/${branch}`, source: 'remote' })
    }
  }

  return plans
}

export const addFeatureWorktree = async (plan: FeatureWorktreePlan, worktreePath: string): Promise<void> => {
  const { branch, source } = plan

  if (source === 'local') {
    await $`git worktree add ${worktreePath} ${branch}`
  } else {
    await $`git worktree add --track -b ${branch} ${worktreePath} origin/${branch}`
  }
}

export const describeFeaturePlan = (plan: FeatureWorktreePlan): string => {
  return `  • ${plan.branch}: existing ${plan.source} branch`
}

export const featureNamesForEcho = (branches: string[]): string => {
  return branches
    .map((branch) => {
      return branch.startsWith(FEATURE_PREFIX) ? branch.slice(FEATURE_PREFIX.length) : branch
    })
    .join(',')
}
