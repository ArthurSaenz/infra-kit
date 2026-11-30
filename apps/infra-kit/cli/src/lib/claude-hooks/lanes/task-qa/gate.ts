// TaskCompleted gate: runs `pnpm run qa` and blocks completion (exit 2) if it fails. The message
// carries the tail of qa's own output — turbo runs with `--output-logs=errors-only`, so that is
// already just the failing checks.
import { execFileSync, spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { basename, dirname, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import process from 'node:process'

import type { EventParse } from '../../event'
import { acquireLock, releaseLock } from '../../lock'
import type { Verdict } from '../../verdict'
import { appendWaitRecord, envInt } from '../../wait-log'
import { stopTree } from './stop-tree'

type Env = Record<string, string | undefined>

const TAIL_CHARS = 4000
// Full-monorepo output runs to megabytes; only the tail is ever reported.
const KEEP_CHARS = 1024 * 1024

// The harness SIGKILLs this hook at its `timeout` (lane table, task-qa: 600 s). A SIGKILL runs no
// `finally` and leaves qa's detached group running, so the gate stops qa itself first: SIGINT at the
// deadline, SIGKILL after GRACE, then MARGIN to log and exit. The deadline counts from hook start
// (`performance.now()` is process uptime), so lock waits are already paid for, and it only fires
// where the harness would have killed anyway — a qa that finishes today still finishes.
export const HARNESS_MS = 600_000
export const MARGIN_MS = 20_000
export const GRACE_MS = 10_000
export const QA_DEADLINE_MS = HARNESS_MS - MARGIN_MS - GRACE_MS

/**
 * Every subagent completion fires a full-monorepo turbo run, contending on the turbo cache. `name`
 * is NOT the edit-check lock, which that lane also holds at the repo root on root-level edits.
 * `staleMs` sits above this lane's 600 s harness timeout.
 *
 * QUEUE, then pass — never refuse: on timeout the gate ALLOWS, because the next completion re-runs
 * qa across the whole monorepo. Why refusing was wrong: README design note "The quality gate queues,
 * it never refuses".
 */
export const QA_LOCK = { name: 'claude-qa.lock', waitMs: 60_000, staleMs: 900_000 } as const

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
 */
export const resolveQaTimings = (env: Env): QaTimings => {
  return {
    deadlineMs: Math.max(envInt('CLAUDE_HOOK_QA_DEADLINE_MS', QA_DEADLINE_MS, env), SEAM_DEADLINE_FLOOR_MS),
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

const failedQa = (taskSubject: string, output: string): Verdict => {
  const tail = output.trimEnd().slice(-TAIL_CHARS)

  return {
    kind: 'block',
    reason: [
      `QA failed. Fix before completing: ${taskSubject}`,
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
 * The task-qa lane's whole run. Logs a `start` record once it holds (or gave up on) the lock and an
 * `end` record with the outcome — README design note "The gate stops its own qa, and logs every run".
 *
 * @example
 * await runGate(parseEvent(stdin), { projectDir: '/repo', cliVersion: '0.51.0' })
 * // => { kind: 'allow' } when qa passes, { kind: 'block', reason: 'QA failed. …' } when it fails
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

  const taskSubject = input.ok ? input.event.taskSubject : ''
  const cwd = options.projectDir

  if (!cwd)
    return { kind: 'block', reason: 'quality-gates: CLAUDE_PROJECT_DIR not set — cannot run QA, failing closed.' }

  const log = (record: Record<string, unknown>): void => {
    const note = appendWaitRecord(record, { cliVersion: options.cliVersion, env })

    if (note) writeStderr(note)
  }

  const lock = acquireLock(cwd, { ...QA_LOCK, waitMs: options.waitMs ?? QA_LOCK.waitMs, env })
  const id = randomUUID()

  log({ event: 'start', id, repo: repoName(cwd), cwd, waitedMs: Math.round(performance.now()), lock: Boolean(lock) })

  if (!lock) {
    log({ event: 'end', id, outcome: 'skipped' })
    writeStderr(
      'quality-gates: another gate held the lock for the whole wait; skipping this run. ' +
        'The next task completion re-runs qa over the whole monorepo.\n',
    )

    return ALLOW
  }

  const ranFrom = performance.now()
  let result: QaResult

  try {
    result = await runQa(cwd, resolveQaTimings(env), env)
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

  return result.status === 0 ? ALLOW : failedQa(taskSubject, result.output)
}
