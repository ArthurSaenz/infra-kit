import { createHash } from 'node:crypto'

/**
 * The one source for the five lanes: the `ik-hook` bin dispatches on it, `--lanes` prints it, and
 * the settings generator writes the owned `hooks` block from it. A new lane enters OPEN, never
 * closed: an older CLI answers an unknown lane with exit 64, which blocks nothing on an open lane but
 * denies every call on a closed one.
 */
export const LANE_NAMES = ['bash-deploy', 'bash-advise', 'edit-protect', 'edit-check', 'subagent-qa'] as const

export type LaneName = (typeof LANE_NAMES)[number]

/** `closed`: behind the `sh` guard and the launcher, allows only on a parsed protocol line. */
export type LaneDirection = 'closed' | 'open'

export interface LaneSpec {
  name: LaneName
  event: 'PreToolUse' | 'PostToolUse' | 'SubagentStop'
  /** `null` for events Claude Code does not filter by tool. */
  matcher: string | null
  direction: LaneDirection
  /** Seconds; `null` keeps the harness default (the launcher carries its own 10 s spawn timeout). */
  timeout: number | null
}

/**
 * The harness cap on the qa gate, and the one source of its qa budget (`gate.ts`). A machine-wide
 * slot queue can hold a full-monorepo qa well past 600 s; a qa the harness kills mid-run is orphaned.
 */
export const SUBAGENT_QA_TIMEOUT_S = 1800

export const LANE_TABLE: readonly LaneSpec[] = [
  { name: 'bash-deploy', event: 'PreToolUse', matcher: 'Bash', direction: 'closed', timeout: null },
  { name: 'bash-advise', event: 'PreToolUse', matcher: 'Bash', direction: 'open', timeout: null },
  { name: 'edit-protect', event: 'PreToolUse', matcher: 'Edit|Write', direction: 'closed', timeout: null },
  { name: 'edit-check', event: 'PostToolUse', matcher: 'Edit|Write', direction: 'open', timeout: 90 },
  // The gate stops qa itself 30 s inside this cap, so it reports before the harness kills it.
  // `SubagentStop`, not `TaskCompleted`: that one fires only on a task-list `TaskUpdate` or an agent
  // team turn, so a gate on it never ran. No matcher: the gate reads the subagent's transcript itself.
  { name: 'subagent-qa', event: 'SubagentStop', matcher: null, direction: 'open', timeout: SUBAGENT_QA_TIMEOUT_S },
]

export const LAUNCHER_FILE_NAME = 'ik-hook-launcher.mjs'

export const matchesLaneName = (value: string): value is LaneName => {
  return (LANE_NAMES as readonly string[]).includes(value)
}

export const laneSpec = (name: LaneName): LaneSpec => {
  return LANE_TABLE.find((spec) => {
    return spec.name === name
  })!
}

/**
 * The fallback each closed lane prints when `node` is missing or the launcher exits outside {0, 2}:
 * the deploy lane in the PreToolUse deny-JSON channel, the edit lane in the stderr + exit 2 channel.
 */
const GUARD_FALLBACK: Record<string, string> = {
  'bash-deploy': `{ printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"infra-kit deploy guard could not run (node or launcher exit %s) - failing closed. Runbook: .claude/hooks/README.md"}}\\n' "$s"; exit 0; }`,
  'edit-protect': `{ printf 'infra-kit edit guard could not run (node or launcher exit %s) - failing closed. Runbook: .claude/hooks/README.md\\n' "$s" >&2; exit 2; }`,
}

/**
 * Not `command -v node && exec node … || deny`: with a `node` that is present but not executable,
 * `exec` fails and a non-interactive `sh`/`zsh` exits 127 — which fails OPEN (measured, plan §4).
 */
const closedLaneGuard = (lane: LaneName): string => {
  const fallback = GUARD_FALLBACK[lane]

  if (fallback === undefined) throw new Error(`closed lane ${lane} has no sh-guard fallback`)

  return `if command -v node >/dev/null 2>&1; then node "$CLAUDE_PROJECT_DIR"/.claude/hooks/${LAUNCHER_FILE_NAME} ${lane}; s=$?; else s=127; fi; [ "$s" = 0 ] || [ "$s" = 2 ] || ${fallback}; exit "$s"`
}

/** The exact `command` string the settings entry for this lane carries. */
export const laneCommand = (spec: LaneSpec): string => {
  return spec.direction === 'closed' ? closedLaneGuard(spec.name) : `ik-hook ${spec.name}`
}

export interface HookCommandEntry {
  type: 'command'
  command: string
  timeout?: number
}

export interface HookMatcherGroup {
  matcher?: string
  hooks: HookCommandEntry[]
}

export type HooksBlock = Partial<Record<LaneSpec['event'], HookMatcherGroup[]>>

/**
 * The owned `hooks` block: one matcher group per (event, matcher), entries in table order. Two lanes
 * under one `Bash` group run as two processes, so each keeps its own fail direction.
 */
export const ownedHooksBlock = (): HooksBlock => {
  const block: HooksBlock = {}

  for (const spec of LANE_TABLE) {
    const groups = (block[spec.event] ??= [])

    let group = groups.find((candidate) => {
      return (candidate.matcher ?? null) === spec.matcher
    })

    if (group === undefined) {
      group = spec.matcher === null ? { hooks: [] } : { matcher: spec.matcher, hooks: [] }
      groups.push(group)
    }

    group.hooks.push(
      spec.timeout === null
        ? { type: 'command', command: laneCommand(spec) }
        : { type: 'command', command: laneCommand(spec), timeout: spec.timeout },
    )
  }

  return block
}

/**
 * Key-sorted JSON, so the digest of a block read back from a hand-formatted `settings.json` equals
 * the digest of the block this table generates. Array order is kept: it is the run order.
 */
export const canonicalJson = (value: unknown): string => {
  if (Array.isArray(value)) {
    return `[${value
      .map((item) => {
        return canonicalJson(item)
      })
      .join(',')}]`
  }

  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => {
        return item !== undefined
      })
      // Code-unit order, not `localeCompare`: the digest must not depend on the machine's locale.
      .sort(([left], [right]) => {
        if (left === right) return 0

        return left < right ? -1 : 1
      })
      .map(([key, item]) => {
        return `${JSON.stringify(key)}:${canonicalJson(item)}`
      })

    return `{${entries.join(',')}}`
  }

  return JSON.stringify(value)
}

/** The `block sha256:` value in the launcher header, and what audit compares a target against. */
export const hooksBlockDigest = (block: HooksBlock = ownedHooksBlock()): string => {
  return createHash('sha256').update(canonicalJson(block)).digest('hex')
}
