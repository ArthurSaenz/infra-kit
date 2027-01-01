import { z } from 'zod'
import { $ } from 'zx'

import { getReleasePRsWithInfo } from 'src/integrations/gh'
import { getMainRepoRoot, getProjectRoot } from 'src/integrations/git'
import { agentMode, runsHeadless } from 'src/lib/agent-mode'
import { commandEcho, confirmOrExit } from 'src/lib/command-echo'
import { StructuredRefusalError } from 'src/lib/errors/structured-refusal-error'
import { logger } from 'src/lib/logger'
import { shellLine } from 'src/lib/shell-quote'
import {
  buildFeatureBranchName,
  defaultFeatureBase,
  findCaseCollision,
  planNewFeatureBranch,
  readFeatureRefs,
  readUpstream,
  resolveFeatureBase,
} from 'src/lib/worktrees'
import { defineMcpTool, textContent } from 'src/types'
import type { RequiredConfirmedOptionArg } from 'src/types'

import { promptFeatureBase, promptFeatureName } from './prompts'

const OPERATION = 'create feature branch'
const ORIGIN_PREFIX = 'origin/'

/**
 * `new`: no branch anywhere, so it is cut from `origin/<base>`. `exists_local`: a local branch with no
 * upstream and nothing on origin — what a failed push or an earlier `--no-push` leaves — so it is only
 * pushed.
 */
export const FEATURE_CREATE_STATES = ['new', 'exists_local'] as const

export type FeatureCreateState = (typeof FEATURE_CREATE_STATES)[number]

export interface FeatureCreateArgs extends RequiredConfirmedOptionArg {
  name?: string
  ticket?: string
  base?: string
  /** Push to origin after creating; false is `--no-push`. Defaults to true. */
  push?: boolean
}

const worktreesAddArgv = (branch: string): string[] => {
  return ['worktrees', 'add', '--feature', branch]
}

const openHint = (branch: string): string => {
  return `open it with \`infra-kit worktrees add --feature ${branch}\``
}

const refuse = (
  reason: string,
  context: { remediation: string; stderrExcerpt: string },
  details: Record<string, unknown>,
): never => {
  throw new StructuredRefusalError({ status: 'refused', reason, ...details, agentMode: agentMode.source }, 2, {
    operation: OPERATION,
    ...context,
  })
}

const resolveBranch = async (args: FeatureCreateArgs): Promise<string> => {
  let { name } = args

  if (!name?.trim() && !args.ticket?.trim()) {
    commandEcho.setInteractive()
    name = await promptFeatureName()
    commandEcho.addOption('--name', name)
  }

  return buildFeatureBranchName({ name, ticket: args.ticket })
}

/** A tracked branch is refused either way; what differs is whether its remote still exists. */
const refuseTracked = (branch: string, upstream: string, remote: string[]): never => {
  const live = !upstream.startsWith(ORIGIN_PREFIX) || remote.includes(upstream.slice(ORIGIN_PREFIX.length))

  if (live) {
    return refuse(
      'exists_published',
      { remediation: openHint(branch), stderrExcerpt: `${branch} already exists and tracks ${upstream}` },
      { branch, upstream },
    )
  }

  return refuse(
    'upstream_gone',
    {
      remediation: `delete it (git branch -D ${branch}) or ${openHint(branch)}`,
      stderrExcerpt: `${branch} was published and its remote ${upstream} is gone`,
    },
    { branch, upstream },
  )
}

/**
 * Which of the states this run may act on, or a refusal for every other one. Asked before the confirm,
 * against origin's live refs, so the preview never promises something the run would refuse.
 */
const classify = async (branch: string, push: boolean): Promise<FeatureCreateState> => {
  const refs = await readFeatureRefs()

  const collisions = findCaseCollision(branch, [
    ...refs.local,
    ...refs.remote.map((ref) => {
      return `${ORIGIN_PREFIX}${ref}`
    }),
  ])

  if (collisions.length > 0) {
    refuse(
      'case_collision',
      {
        remediation: 'pick a name that differs in more than case, or open the existing branch with worktrees add',
        stderrExcerpt: `${branch} differs only in case from ${collisions.join(' and ')}`,
      },
      { branch, conflicts: collisions },
    )
  }

  const isLocal = refs.local.includes(branch)
  const onOrigin = refs.remote.includes(branch)

  if (!isLocal) {
    if (onOrigin) {
      refuse(
        'exists_remote',
        { remediation: openHint(branch), stderrExcerpt: `${branch} already exists on origin` },
        { branch },
      )
    }

    return 'new'
  }

  const upstream = await readUpstream(branch)

  if (upstream) return refuseTracked(branch, upstream, refs.remote)

  if (onOrigin) {
    refuse(
      'diverged',
      {
        remediation: `compare them (git log ${branch}...${ORIGIN_PREFIX}${branch}), then rename or delete one`,
        stderrExcerpt: `local ${branch} has no upstream and ${ORIGIN_PREFIX}${branch} also exists`,
      },
      { branch, refs: [branch, `${ORIGIN_PREFIX}${branch}`] },
    )
  }

  if (!push) {
    refuse(
      'exists_local',
      {
        remediation: `${openHint(branch)}, or drop --no-push to publish it`,
        stderrExcerpt: `${branch} already exists locally`,
      },
      { branch },
    )
  }

  return 'exists_local'
}

/** The TTY offers open releases as bases; with none open, the default needs no question. */
const resolveBase = async (base: string | undefined): Promise<string> => {
  let chosen = base

  if (chosen === undefined && !runsHeadless()) {
    const releases = (await getReleasePRsWithInfo()).map((pr) => {
      return pr.branch
    })

    if (releases.length > 0) {
      commandEcho.setInteractive()
      chosen = await promptFeatureBase(releases, await defaultFeatureBase())
    }
  }

  const resolved = await resolveFeatureBase(chosen)

  commandEcho.addOption('--base', resolved)

  return resolved
}

const previewLine = (args: {
  branch: string
  state: FeatureCreateState
  base: string
  push: boolean
  baseIgnored: boolean
}): string => {
  const { branch, state, base, push, baseIgnored } = args
  const pushed = `pushed to origin (git push -u origin ${branch})`

  if (state === 'exists_local') {
    const ignored = baseIgnored ? ' (--base ignored: the branch already exists)' : ''

    return `  • ${branch}: existing local branch, will be ${pushed}${ignored}`
  }

  const created = `  • ${branch}: new branch from origin/${base}`

  return push ? `${created}, then ${pushed}` : `${created}, local only (--no-push)`
}

/** `-C` is a root option, so it leads; a linked worktree's own checkout is not where worktrees live. */
const followUpArgv = async (branch: string): Promise<string[]> => {
  const [root, main] = await Promise.all([getProjectRoot(), getMainRepoRoot()])

  return root === main ? worktreesAddArgv(branch) : ['-C', main, ...worktreesAddArgv(branch)]
}

/** The stderr of a failed push, or undefined when it went through. */
const pushBranch = async (branch: string): Promise<string | undefined> => {
  const pushed = await $({ nothrow: true, quiet: true })`git push -u origin ${branch}`

  if (pushed.exitCode === 0) return undefined

  return pushed.stderr.trim() || `git push exited ${pushed.exitCode}`
}

/**
 * `feature create`: cut `feature/<name>` from `origin/<base>` and push it, or push a local branch an
 * earlier run left unpushed. Never switches branches and never creates a worktree: the follow-up
 * `worktrees add` argv comes back in `next`.
 */
export const featureCreate = async (args: FeatureCreateArgs) => {
  const { confirmedCommand } = args
  const push = args.push !== false
  const branch = await resolveBranch(args)
  const state = await classify(branch, push)
  let base = ''

  if (state === 'new') {
    base = await resolveBase(args.base)
    await planNewFeatureBranch({ branch, base })
  }

  if (!push) commandEcho.addOption('--no-push', true)

  const question = state === 'new' ? `Create ${branch}?` : `Push ${branch} to origin?`

  const preview = previewLine({ branch, state, base, push, baseIgnored: args.base !== undefined })

  await confirmOrExit(confirmedCommand, [question, preview].join('\n'), {
    plan: { branch, base, state, push },
  })

  if (!confirmedCommand) commandEcho.addOption('--yes', true)

  if (state === 'new') {
    await $({ quiet: true })`git branch --no-track ${branch} origin/${base}`
    logger.info(`🌱 Created ${branch} from origin/${base}`)
  }

  const pushError = push ? await pushBranch(branch) : undefined

  if (!push) {
    logger.info('ℹ️ Not pushed (--no-push)')
  } else if (pushError === undefined) {
    logger.info(`⬆️ Pushed to origin/${branch}`)
  } else {
    logger.error(
      `❌ Push of ${branch} failed; the local branch is kept. Re-run \`infra-kit feature create\` with the same name to push it: ${pushError}`,
    )
  }

  const next = await followUpArgv(branch)

  logger.info(`➡️ Next: infra-kit ${shellLine(next)}`)
  commandEcho.print()

  const structuredContent = {
    branch,
    base,
    state,
    pushed: push && pushError === undefined,
    next,
    ...(pushError === undefined ? {} : { pushError }),
  }

  return {
    content: textContent(JSON.stringify(structuredContent, null, 2)),
    structuredContent,
  }
}

export const featureCreateMcpTool = defineMcpTool({
  name: 'feature-create',
  description:
    'Create a feature/<name> branch from origin/<base> and push it to origin with an upstream (push is the default; push=false keeps it local). A ticket key typed upper-case at the start of the name (ABC-123) keeps its case; the rest becomes a lower-case slug. Never switches branches and never creates a worktree: "next" is the worktrees add argv that opens it. A local branch with no upstream and nothing on origin (a failed push, or an earlier push=false) is only pushed. Every other existing branch is refused with exit 2 and a reason: case_collision, exists_local (push=false), exists_published, upstream_gone, exists_remote or diverged. A failed push exits 1 with status partial_failure and keeps the local branch; the re-run pushes it.',
  requiresHumanConfirm: true,
  inputSchema: {
    name: z
      .string()
      .optional()
      .describe('Feature name, e.g. "checkout v2" or "ABC-123 checkout v2". Required unless "ticket" is passed.'),
    ticket: z
      .string()
      .optional()
      .describe('Ticket key, e.g. "ABC-123" (upper-cased); it leads the branch name: feature/ABC-123-<name>.'),
    base: z
      .string()
      .optional()
      .describe(
        'Base to cut from: "dev" (default; "main" in a gitFlow main repo, or the default branch of a repo without dev), "main", or a release ref ("1.4.0", "release/v1.4.0").',
      ),
    push: z
      .boolean()
      .optional()
      .describe('Push the branch to origin with an upstream. Defaults to true; false keeps it local (--no-push).'),
  },
  outputSchema: {
    branch: z.string().describe('The feature branch, e.g. feature/ABC-123-checkout-v2'),
    base: z.string().describe("The base the new branch was cut from, or '' when an existing local branch was pushed"),
    state: z
      .enum(FEATURE_CREATE_STATES)
      .describe("'new' = cut from origin/<base>; 'exists_local' = an existing local branch, only pushed"),
    pushed: z.boolean().describe('Whether the branch is now on origin with an upstream'),
    next: z.array(z.string()).describe('The infra-kit argv that opens the branch in a worktree'),
    pushError: z.string().optional().describe('Why the push failed; present only then'),
  },
  handler: featureCreate,
})
