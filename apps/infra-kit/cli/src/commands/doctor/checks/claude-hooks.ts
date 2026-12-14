import process from 'node:process'

import { defaultIkHookProbeDeps, probeIkHookLanes } from 'src/lib/claude-hooks/ik-hook-probe'
import type { IkHookProbeDeps, ProbeResult } from 'src/lib/claude-hooks/ik-hook-probe'
import {
  LAUNCHER_RELATIVE_PATH,
  SETTINGS_RELATIVE_PATH,
  hasActiveClaudeHooks,
  ownedBlockMatchesHeader,
  readClaudeHooksState,
} from 'src/lib/claude-hooks/settings-registration'
import type { ClaudeHooksState } from 'src/lib/claude-hooks/settings-registration'

import type { CheckResult } from '../check-result'

/** The PATH a launchd-started GUI session gets: no pnpm bin dir, so (here) no `node` and no `ik-hook`. */
export const LAUNCHD_PATH = '/usr/bin:/bin:/usr/sbin:/sbin'

export type { ProbeResult }

export type ClaudeHooksDoctorDeps = IkHookProbeDeps

const NAME = 'claude hooks'

/** The generated pieces disagreeing with each other — the same self-referential test audit runs in a target. */
const blockProblems = (state: ClaudeHooksState): string[] => {
  if (state.settings.kind === 'unparseable') return [`${SETTINGS_RELATIVE_PATH} ${state.settings.reason}`]

  const problems: string[] = []

  if (state.launcher === null) problems.push(`${LAUNCHER_RELATIVE_PATH} is missing`)
  else if (!ownedBlockMatchesHeader(state))
    problems.push("the hooks block does not hash to the launcher header's digest")

  if (state.legacyCommands.length > 0) problems.push('legacy hook entries remain next to the generated ones')

  return problems
}

/** `command -v` under the login-less PATH: a GUI-launched Claude Code session resolves hooks there. */
const missingOnLaunchdPath = (deps: ClaudeHooksDoctorDeps): string[] => {
  return ['node', 'ik-hook'].filter((binary) => {
    // `$1`, not interpolation: the binary name never becomes shell text.
    return deps.run('/bin/sh', ['-c', 'command -v "$1"', 'sh', binary], { PATH: LAUNCHD_PATH }).status !== 0
  })
}

interface LaneGaps {
  closed: string[]
  open: string[]
  unrunnable: boolean
}

/** Lanes the repo's block names that this machine's `ik-hook --lanes` does not list. */
const laneGaps = (state: ClaudeHooksState, deps: ClaudeHooksDoctorDeps): LaneGaps => {
  const known = probeIkHookLanes(deps)

  if (known === null) return { closed: [], open: [], unrunnable: true }

  const missing = state.lanes.filter((entry) => {
    return !known.has(entry.lane)
  })

  return {
    closed: missing
      .filter((entry) => {
        return entry.closed
      })
      .map((entry) => {
        return entry.lane
      }),
    open: missing
      .filter((entry) => {
        return !entry.closed
      })
      .map((entry) => {
        return entry.lane
      }),
    unrunnable: false,
  }
}

/**
 * The `claude hooks` row. A `skip` outside a git repo and in a legacy-only repo (no generated piece
 * yet), so the row is dormant until a repo is migrated. Otherwise it fails when a closed lane cannot
 * run — the closed lanes then deny every Bash or Edit/Write — and warns when only an open lane is
 * missing, or when a session started outside a login shell would not find `node` or `ik-hook`.
 *
 * @example
 * checkClaudeHooks('/repo/with/legacy/hooks') // => { name: 'claude hooks', status: 'skip', … }
 */
export const checkClaudeHooks = (
  gitRoot: string | null,
  deps: ClaudeHooksDoctorDeps = defaultIkHookProbeDeps(process.env.PATH),
): CheckResult => {
  if (gitRoot === null) return { name: NAME, status: 'skip', message: 'not inside a git repository' }

  const state = readClaudeHooksState(gitRoot)

  if (!hasActiveClaudeHooks(state)) {
    return {
      name: NAME,
      status: 'skip',
      message: 'this repo has no generated hooks (legacy or none) — nothing to check',
    }
  }

  const failures = blockProblems(state)
  const warnings: string[] = []
  const gaps = laneGaps(state, deps)

  if (gaps.unrunnable) {
    failures.push(
      '`ik-hook --lanes` does not run on this PATH — every closed lane denies; reinstall: pnpm add -g infra-kit@latest',
    )
  }

  if (gaps.closed.length > 0) {
    failures.push(
      `this ik-hook lacks closed lane(s) ${gaps.closed.join(', ')} — they deny every call; update infra-kit`,
    )
  }

  if (gaps.open.length > 0) warnings.push(`this ik-hook lacks open lane(s) ${gaps.open.join(', ')} — update infra-kit`)

  const offPath = missingOnLaunchdPath(deps)

  if (offPath.length > 0) {
    warnings.push(
      `${offPath.join(' and ')} not on ${LAUNCHD_PATH} — sessions started outside a login shell will deny all Bash`,
    )
  }

  if (failures.length > 0) return { name: NAME, status: 'fail', message: [...failures, ...warnings].join('; ') }

  if (warnings.length > 0) return { name: NAME, status: 'warn', message: warnings.join('; ') }

  return {
    name: NAME,
    status: 'pass',
    message: `hooks-revision ${state.header!.revision}: block digest matches, ik-hook runs every lane, node and ik-hook resolve without a login shell`,
  }
}
