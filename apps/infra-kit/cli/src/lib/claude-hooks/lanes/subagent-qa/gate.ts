// SubagentStop gate: after a subagent that edited files, runs `pnpm run qa` and keeps the subagent
// from stopping (exit 2) if it fails. The message carries the tail of qa's own output — turbo runs
// with `--output-logs=errors-only`, so that is already just the failing checks.
import { execFileSync, spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { basename, dirname, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import process from 'node:process'

import type { EventParse } from '../../event'
import { SUBAGENT_QA_TIMEOUT_S } from '../../lane-table'
import { acquireLock, releaseLock } from '../../lock'
import type { Verdict } from '../../verdict'
import { appendWaitRecord, envInt } from '../../wait-log'
import { effectiveHarnessTimeoutS } from './harness-budget'
import { stopTree } from './stop-tree'

type Env = Record<string, string | undefined>

const TAIL_CHARS = 4000
// Full-monorepo output runs to megabytes; only the tail is ever reported.
const KEEP_CHARS = 1024 * 1024

// The harness SIGKILLs this hook at its `timeout`. A SIGKILL runs no `finally` and leaves qa's detached
// group running, so the gate stops qa itself first: SIGINT at the deadline, SIGKILL after GRACE, then
// MARGIN to log and exit. The deadline counts from hook start (`performance.now()` is process uptime),
// so lock waits are already paid for, and it only fires where the harness would have killed anyway.
// HARNESS_MS is the lane-table cap; a run budgets from the cap its settings really carry
// (`effectiveHarnessTimeoutS`), which an un-regenerated repo keeps at 600 s.
export const HARNESS_MS = SUBAGENT_QA_TIMEOUT_S * 1000
export const MARGIN_MS = 20_000
export const GRACE_MS = 10_000
export const QA_DEADLINE_MS = HARNESS_MS - MARGIN_MS - GRACE_MS

/**
 * Every subagent that edited files fires a full-monorepo turbo run, contending on the turbo cache. `name`
 * is NOT the edit-check lock, which that lane also holds at the repo root on root-level edits.
 * `staleMs` sits above this lane's harness timeout, so a qa still inside its budget is never declared stale.
 *
 * QUEUE, then pass — never refuse: on timeout the gate ALLOWS, because the next such subagent re-runs
 * qa across the whole monorepo. Why refusing was wrong: README design note "The quality gate queues,
 * it never refuses".
 */
export const QA_LOCK = { name: 'claude-qa.lock', waitMs: 60_000, staleMs: 2_100_000 } as const

const SEAM_DEADLINE_FLOOR_MS = 1000
const SEAM_GRACE_FLOOR_MS = 100

export interface QaTimings {
  deadlineMs: number
  graceMs: number
}

/**
 * `CLAUDE_HOOK_QA_DEADLINE_MS` / `CLAUDE_HOOK_QA_GRACE_MS` are TEST SEAMS only, so the suite can reach
 * the stop path in seconds. Floored: a near-zero deadline would stop every qa and allow, which is a
 * kill switch, not a seam.
 *
 * @example
 * resolveQaTimings({ CLAUDE_HOOK_QA_DEADLINE_MS: '0' }) // => { deadlineMs: 1000, graceMs: 10000 }
 * resolveQaTimings({}, 600_000) // => { deadlineMs: 570000, graceMs: 10000 }
 */
export const resolveQaTimings = (env: Env, harnessMs: number = HARNESS_MS): QaTimings => {
  const deadlineMs = harnessMs - MARGIN_MS - GRACE_MS

  return {
    deadlineMs: Math.max(envInt('CLAUDE_HOOK_QA_DEADLINE_MS', deadlineMs, env), SEAM_DEADLINE_FLOOR_MS),
    graceMs: Math.max(envInt('CLAUDE_HOOK_QA_GRACE_MS', GRACE_MS, env), SEAM_GRACE_FLOOR_MS),
  }
}

export type StopReason = 'timeout' | 'interrupted'

interface QaResult {
  status: number | null
  output: string
  stopping: StopReason | null
  orphans: number
}

// Close, or give up after `ms`, with the timer cleared: a pending timer would hold this process open
// after the gate has answered, because the entry sets `exitCode` instead of calling `exit()`.
const closedWithin = (child: ChildProcess, ms: number): Promise<void> => {
  return new Promise((done) => {
    const timer = setTimeout(done, ms)

    child.once('close', () => {
      clearTimeout(timer)
      done()
    })
  })
}

const FORWARDED_SIGNALS: NodeJS.Signals[] = ['SIGTERM', 'SIGINT', 'SIGHUP']

// `detached` gives qa its own process group, so one signal reaches pnpm, turbo and the shell chain.
// The price is that qa no longer dies with this hook, which is why SIGTERM/SIGINT/SIGHUP sent here
// are forwarded rather than left to their default.
const runQa = (cwd: string, timings: QaTimings, env: Env): Promise<QaResult> => {
  return new Promise((resolveRun) => {
    // eslint-disable-next-line sonarjs/no-os-command-from-path -- the user's own pnpm, which only PATH locates
    const child = spawn('pnpm', ['run', 'qa'], {
      cwd,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      // Marks the descent for the gates qa's own test suite spawns. See the guard in runGate.
      env: { ...env, CLAUDE_HOOK_QA_NESTED: '1' },
    })

    let output = ''

    const collect = (chunk: string): void => {
      output += chunk
      if (output.length > 2 * KEEP_CHARS) output = output.slice(-KEEP_CHARS)
    }

    child.stdout!.setEncoding('utf8').on('data', collect)
    child.stderr!.setEncoding('utf8').on('data', collect)

    // First reason wins: a SIGTERM arriving while the deadline is already reaping changes nothing.
    // Once qa has exited its status is the verdict: a stop arriving while the pipes drain must not
    // relabel a finished, failed qa as stopped and let it through.
    let exited = false
    let stopping: StopReason | null = null
    let reaping: Promise<number> | null = null

    const stop = (reason: StopReason, firstSignal: NodeJS.Signals): void => {
      if (reaping || exited || child.pid === undefined) return
      stopping = reason
      reaping = stopTree(child.pid, firstSignal, timings.graceMs)
    }

    const timer = setTimeout(
      () => {
        stop('timeout', 'SIGINT')
      },
      Math.max(0, timings.deadlineMs - performance.now()),
    )

    const forwarded = FORWARDED_SIGNALS.map((name) => {
      const handler = (): void => {
        stop('interrupted', name)
      }

      process.on(name, handler)

      return [name, handler] as const
    })

    const finish = (status: number | null, orphans: number, error?: Error): void => {
      clearTimeout(timer)
      for (const [name, handler] of forwarded) process.off(name, handler)
      resolveRun({ status, output: error ? `${output}${error.message}` : output, stopping, orphans })
    }

    child.on('error', (error) => {
      finish(null, 0, error)
    })

    // `exit`, not `close`: turbo's tasks inherit the pipes, and an orphan holding them would keep
    // `close` from ever firing. Give buffered output a moment, then let go of the pipes.
    child.on('exit', async (status) => {
      exited = true
      clearTimeout(timer)
      await closedWithin(child, 1000)
      child.stdout!.destroy()
      child.stderr!.destroy()
      // qa can exit on the first SIGINT while its tasks are still being reaped.
      finish(status, reaping ? await reaping : 0)
    })
  })
}

const repoName = (cwd: string): string => {
  try {
    // eslint-disable-next-line sonarjs/no-os-command-from-path -- the user's own git, which only PATH locates
    const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })

    return basename(dirname(resolve(common.trim())))
  } catch {
    return basename(cwd)
  }
}

/** The tools whose call means the subagent wrote a file. A write through Bash is not seen. */
export const EDIT_TOOLS: ReadonlySet<string> = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit'])

const hasRecordShape = (value: unknown): value is Record<string, unknown> => {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const lineCallsEditTool = (line: string): boolean => {
  // Cheap reject first: most transcript lines are tool results and text, megabytes of them.
  if (!line.includes('"tool_use"')) return false

  let entry: unknown

  try {
    entry = JSON.parse(line)
  } catch {
    // A line cut short by a concurrent append; the call it held is on a whole line already.
    return false
  }

  const message = hasRecordShape(entry) ? entry.message : null
  const content = hasRecordShape(message) && Array.isArray(message.content) ? message.content : []

  return content.some((block) => {
    return (
      hasRecordShape(block) && block.type === 'tool_use' && typeof block.name === 'string' && EDIT_TOOLS.has(block.name)
    )
  })
}

/**
 * Whether the subagent's transcript holds an Edit or Write call. A read-only subagent (a search, a
 * review) cannot have broken qa, and a failure would hand it a fix it has no tool for. No path, or a
 * transcript that cannot be read, counts as edited: the gate runs when it cannot tell.
 *
 * @example
 * subagentEditedFiles('') // => true
 */
export const subagentEditedFiles = (transcriptPath: string): boolean => {
  if (transcriptPath === '') return true

  let text: string

  try {
    text = readFileSync(transcriptPath, 'utf8')
  } catch {
    return true
  }

  return text.split('\n').some(lineCallsEditTool)
}

const failedQa = (agentType: string, output: string): Verdict => {
  const tail = output.trimEnd().slice(-TAIL_CHARS)
  const who = agentType ? ` (subagent: ${agentType})` : ''

  return {
    kind: 'block',
    reason: [
      `QA failed. Fix it before you stop${who}.`,
      '',
      tail || '(qa produced no output)',
      '',
      'Re-run in full with: pnpm run qa',
    ].join('\n'),
  }
}

export interface GateOptions {
  projectDir: string | null
  /** Stamped on every wait-log record. */
  cliVersion: string
  /** Where the seams and the descent flag are read, and what qa inherits. */
  env?: Env
  /** Where skip and stop notices go; the entry owns the verdict's own channel. */
  writeStderr?: (text: string) => void
  /** Overrides `QA_LOCK.waitMs`. */
  waitMs?: number
}

const ALLOW: Verdict = { kind: 'allow' }

/**
 * The subagent-qa lane's whole run. Logs a `start` record once it holds (or gave up on) the lock and an
 * `end` record with the outcome — README design note "The gate stops its own qa, and logs every run".
 *
 * @example
 * await runGate(parseEvent(stdin), { projectDir: '/repo', cliVersion: '0.51.0' })
 * // => { kind: 'allow' } when qa passes or the subagent edited nothing,
 * //    { kind: 'block', reason: 'QA failed. …' } when it fails
 */
export const runGate = async (input: EventParse, options: GateOptions): Promise<Verdict> => {
  const env = options.env ?? process.env

  const writeStderr =
    options.writeStderr ??
    ((text: string) => {
      process.stderr.write(text)
    })

  // SELF-DESCENT GUARD, before anything else so there is no lock to unwind. qa runs this package's
  // tests, which spawn this lane again; without the guard that inner gate would queue behind its own
  // grandparent's lock. The lock serialises peers; this stops recursion.
  if (env.CLAUDE_HOOK_QA_NESTED) return ALLOW

  const agentType = input.ok ? input.event.agentType : ''
  const cwd = options.projectDir

  if (!cwd)
    return { kind: 'block', reason: 'quality-gates: CLAUDE_PROJECT_DIR not set — cannot run QA, failing closed.' }

  const log = (record: Record<string, unknown>): void => {
    const note = appendWaitRecord(record, { cliVersion: options.cliVersion, env })

    if (note) writeStderr(note)
  }

  // ONE round of feedback. The harness sets `stop_hook_active` once a stop hook has blocked this
  // subagent; blocking again on a qa it cannot fix (a flake, another session's edit) never ends.
  if (input.ok && input.event.stopHookActive) {
    log({ event: 'skip', reason: 'stop-hook-active', repo: repoName(cwd), cwd, agentType })
    writeStderr('quality-gates: this subagent already got one qa failure; not blocking it again.\n')

    return ALLOW
  }

  if (input.ok && !subagentEditedFiles(input.event.agentTranscriptPath)) {
    log({ event: 'skip', reason: 'no-edits', repo: repoName(cwd), cwd, agentType })

    return ALLOW
  }

  const lock = acquireLock(cwd, { ...QA_LOCK, waitMs: options.waitMs ?? QA_LOCK.waitMs, env })
  const id = randomUUID()
  const timings = resolveQaTimings(env, effectiveHarnessTimeoutS(cwd) * 1000)

  log({
    event: 'start',
    id,
    repo: repoName(cwd),
    cwd,
    agentType,
    waitedMs: Math.round(performance.now()),
    lock: Boolean(lock),
    deadlineMs: timings.deadlineMs,
  })

  if (!lock) {
    log({ event: 'end', id, outcome: 'skipped' })

    writeStderr(
      'quality-gates: another gate held the lock for the whole wait; skipping this run. ' +
        'The next subagent that edits files re-runs qa over the whole monorepo.\n',
    )

    return ALLOW
  }

  const ranFrom = performance.now()
  let result: QaResult

  try {
    result = await runQa(cwd, timings, env)
  } finally {
    releaseLock(lock)
  }

  const outcome = result.stopping ?? (result.status === 0 ? 'ran' : 'failed')

  log({
    event: 'end',
    id,
    outcome,
    ranMs: Math.round(performance.now() - ranFrom),
    exit: result.status,
    orphans: result.orphans,
  })

  // Same reasoning as the skip above: a qa the gate had to stop says nothing about the task.
  if (result.stopping) {
    writeStderr(`quality-gates: qa was stopped (${outcome}) before it finished; not blocking.\n`)

    return ALLOW
  }

  return result.status === 0 ? ALLOW : failedQa(agentType, result.output)
}
