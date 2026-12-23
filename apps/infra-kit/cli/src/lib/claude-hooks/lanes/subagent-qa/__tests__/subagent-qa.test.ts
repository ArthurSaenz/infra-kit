// The gate is the sole test signal, so what it SAYS when qa fails is load-bearing. The real
// `pnpm run qa` is never invoked: each case points the built `ik-hook subagent-qa` at a scratch project
// with a fake `qa` script. Serial (vitest.config.ts): the deadline and reaping cases own real
// process groups.
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import packageJson from '../../../../../../package.json' with { type: 'json' }
import { buildIkHook, cleanupHarness } from '../../../__tests__/helpers/hook-harness'
import { SUBAGENT_QA_TIMEOUT_S, laneSpec } from '../../../lane-table'
import { acquireLock, releaseLock } from '../../../lock'
import { EDIT_LOCK } from '../../edit-check/pipeline'
import { GRACE_MS, HARNESS_MS, MARGIN_MS, QA_DEADLINE_MS, QA_LOCK, resolveQaTimings } from '../gate'
import { HARNESS_DEFAULT_TIMEOUT_S, effectiveHarnessTimeoutS } from '../harness-budget'
import {
  SCRATCH_LOG_DIR,
  freshLogDir,
  gateEnv,
  hasLiveProcess,
  killAll,
  makeHangingProject,
  makeScratchProject,
  readWaits,
  runGateSync,
  sleep,
  startGate,
  waitFor,
} from './helpers/qa-fixture'

const CLAUDE_HOOKS_DIR = resolve(import.meta.dirname, '../../..')

let entryPath = ''

beforeAll(async () => {
  ;({ entryPath } = await buildIkHook())
}, 60_000)

afterAll(() => {
  cleanupHarness()
  rmSync(SCRATCH_LOG_DIR, { recursive: true, force: true })
})

const qaLockPath = (dir: string): string => {
  return join(dir, 'node_modules', '.cache', 'claude-qa.lock')
}

describe('subagent-qa verdicts', { timeout: 60_000 }, () => {
  // The whole point of capturing qa's output instead of letting it stream.
  it("reports the failing check's own output, not a generic sentence", () => {
    const project = makeScratchProject('echo "src/x.ts(4,7): error TS2322: nope" && exit 1')

    try {
      const res = runGateSync(entryPath, gateEnv({ CLAUDE_PROJECT_DIR: project.dir }))

      expect(res.status, 'a failing qa must keep the subagent from stopping').toBe(2)
      expect(res.stderr).toMatch(/TS2322/)
      expect(res.stderr).toContain('QA failed. Fix it before you stop (subagent: executor).')
      expect(res.stderr, 'and it must say how to re-run the whole thing').toMatch(/pnpm run qa/)
      expect(res.stdout).toBe('')
    } finally {
      project.cleanup()
    }
  })

  // As the legacy gate: an empty or malformed event only loses the subagent's type; qa still judges.
  it.each(['', '{bad'])('still runs qa on the event %j', (input) => {
    const project = makeScratchProject('echo QA_RAN_ON_A_BAD_EVENT && exit 1')

    try {
      const res = runGateSync(entryPath, gateEnv({ CLAUDE_PROJECT_DIR: project.dir }), input)

      expect(res.status).toBe(2)
      expect(res.stderr).toContain('QA failed. Fix it before you stop.\n')
      expect(res.stderr).toMatch(/QA_RAN_ON_A_BAD_EVENT/)
    } finally {
      project.cleanup()
    }
  })

  it('produces a usable message for a qa failure with no output', () => {
    const project = makeScratchProject('exit 1')

    try {
      const res = runGateSync(entryPath, gateEnv({ CLAUDE_PROJECT_DIR: project.dir }))

      expect(res.status).toBe(2)
      expect(res.stderr).toMatch(/QA failed/)
    } finally {
      project.cleanup()
    }
  })

  it('allows silently when qa passes', () => {
    const project = makeScratchProject('exit 0')

    try {
      expect(runGateSync(entryPath, gateEnv({ CLAUDE_PROJECT_DIR: project.dir }))).toMatchObject({
        status: 0,
        stdout: '',
        stderr: '',
      })
    } finally {
      project.cleanup()
    }
  })

  it('fails closed when CLAUDE_PROJECT_DIR is unset (exit 2)', () => {
    const res = runGateSync(entryPath, gateEnv({ CLAUDE_PROJECT_DIR: '' }))

    expect(res.status).toBe(2)
    expect(res.stderr).toMatch(/failing closed/)
  })

  // The depth guard, which stops `gate -> qa -> this suite -> gate`. The scratch qa FAILS on purpose:
  // a passing one produces no gate output, so these assertions would hold guard or no guard.
  it('returns from a nested gate without running qa at all', () => {
    const project = makeScratchProject('echo NESTED_QA_MUST_NOT_RUN && exit 1')

    try {
      const res = runGateSync(entryPath, gateEnv({ CLAUDE_PROJECT_DIR: project.dir, CLAUDE_HOOK_QA_NESTED: '1' }))

      expect(res.status, 'a nested gate must not block the outer completion').toBe(0)
      expect(`${res.stdout}${res.stderr}`).not.toMatch(/NESTED_QA_MUST_NOT_RUN/)
      expect(existsSync(qaLockPath(project.dir)), 'a nested gate must not leave a lock behind').toBe(false)
    } finally {
      project.cleanup()
    }
  })

  // A transcript is one JSON object per line; a tool call is a `tool_use` block of an assistant message.
  const transcriptOf = (dir: string, tools: readonly string[], tail = ''): string => {
    const lines = tools.map((name) => {
      return JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_1', name }] } })
    })

    const path = join(dir, 'agent.jsonl')

    // The result line names an edit tool in plain text: only a `tool_use` block may count.
    writeFileSync(
      path,
      [...lines, JSON.stringify({ type: 'user', message: { content: 'ran "name":"Edit"' } }), tail].join('\n'),
    )

    return path
  }

  const stopEvent = (fields: Record<string, unknown>): string => {
    return JSON.stringify({ hook_event_name: 'SubagentStop', agent_type: 'Explore', ...fields })
  }

  // A read-only subagent cannot have broken qa, and a failure would hand it a fix it has no tool for.
  it.each([[['Read', 'Grep', 'Bash']], [[]]])('skips qa for a subagent whose transcript calls only %j', (tools) => {
    const project = makeScratchProject('echo QA_MUST_NOT_RUN && exit 1')
    const logDir = freshLogDir()

    try {
      const input = stopEvent({ agent_transcript_path: transcriptOf(project.dir, tools) })

      const res = runGateSync(
        entryPath,
        gateEnv({ CLAUDE_PROJECT_DIR: project.dir, CLAUDE_HOOK_LOG_DIR: logDir }),
        input,
      )

      expect(res).toMatchObject({ status: 0, stdout: '', stderr: '' })
      expect(readWaits(logDir)).toMatchObject([{ event: 'skip', reason: 'no-edits', agentType: 'Explore' }])
    } finally {
      rmSync(logDir, { recursive: true, force: true })
      project.cleanup()
    }
  })

  it.each(['Edit', 'Write', 'MultiEdit', 'NotebookEdit'])(
    'runs qa for a subagent whose transcript calls %s',
    (tool) => {
      const project = makeScratchProject('echo QA_RAN && exit 1')

      try {
        // A cut-short last line, as a concurrent append leaves it, must not hide the call above it.
        const input = stopEvent({ agent_transcript_path: transcriptOf(project.dir, ['Read', tool], '{"type":"assist') })
        const res = runGateSync(entryPath, gateEnv({ CLAUDE_PROJECT_DIR: project.dir }), input)

        expect(res.status).toBe(2)
        expect(res.stderr).toMatch(/QA_RAN/)
      } finally {
        project.cleanup()
      }
    },
  )

  // The gate runs when it cannot tell: a missing transcript must never read as "edited nothing".
  it('runs qa when the transcript cannot be read', () => {
    const project = makeScratchProject('echo QA_RAN && exit 1')

    try {
      const input = stopEvent({ agent_transcript_path: join(project.dir, 'absent.jsonl') })

      expect(runGateSync(entryPath, gateEnv({ CLAUDE_PROJECT_DIR: project.dir }), input).status).toBe(2)
    } finally {
      project.cleanup()
    }
  })

  // One round of feedback: a second block on a qa the subagent cannot fix would never end.
  it('does not run qa again for a subagent a stop hook already blocked', () => {
    const project = makeScratchProject('echo QA_MUST_NOT_RUN && exit 1')
    const logDir = freshLogDir()

    try {
      const input = stopEvent({ stop_hook_active: true, agent_transcript_path: transcriptOf(project.dir, ['Edit']) })

      const res = runGateSync(
        entryPath,
        gateEnv({ CLAUDE_PROJECT_DIR: project.dir, CLAUDE_HOOK_LOG_DIR: logDir }),
        input,
      )

      expect(res.status).toBe(0)
      expect(res.stderr).toMatch(/already got one qa failure/)
      expect(res.stderr).not.toMatch(/QA_MUST_NOT_RUN/)
      expect(readWaits(logDir)).toMatchObject([{ event: 'skip', reason: 'stop-hook-active' }])
    } finally {
      rmSync(logDir, { recursive: true, force: true })
      project.cleanup()
    }
  })

  // A leaked lock would refuse every subsequent subagent until staleMs (fifteen minutes) elapsed.
  it('releases the qa lock even when qa fails', () => {
    const project = makeScratchProject('exit 1')

    try {
      expect(runGateSync(entryPath, gateEnv({ CLAUDE_PROJECT_DIR: project.dir })).status).toBe(2)
      expect(existsSync(qaLockPath(project.dir))).toBe(false)
    } finally {
      project.cleanup()
    }
  })
})

describe('subagent-qa lock', { timeout: 60_000 }, () => {
  // SKIPS rather than refuses: a peer's lock used to fail a task that was itself fine. The scratch qa
  // FAILS on purpose — a passing one produces no output, so "did not run qa" would hold regardless.
  // The env seam floors at 1 s, so this waits 1 s, not 0.
  it('skips its run instead of failing the task when it cannot get the lock', () => {
    const project = makeScratchProject('echo CONTENDED_QA_MUST_NOT_RUN && exit 1')
    const held = acquireLock(project.dir, { ...QA_LOCK, waitMs: 0, env: {} })

    expect(held, 'precondition: the test holds the qa lock').not.toBeNull()

    try {
      const res = runGateSync(entryPath, gateEnv({ CLAUDE_PROJECT_DIR: project.dir, CLAUDE_HOOK_LOCK_WAIT_MS: '0' }))

      expect(res.status, 'a busy gate must not fail a task that is itself fine').toBe(0)
      expect(`${res.stdout}${res.stderr}`).not.toMatch(/CONTENDED_QA_MUST_NOT_RUN/)
      expect(res.stderr, 'the skip must be visible, not silent').toMatch(/skipping this run/i)
    } finally {
      releaseLock(held)
      project.cleanup()
    }
  })

  // The QUEUE half of the contract: skipping immediately and skipping after a wait are
  // indistinguishable from the skip case alone.
  it('waits for a busy lock and then runs, rather than skipping immediately', async () => {
    const project = makeScratchProject('echo QUEUED_QA_RAN && exit 1')
    const held = acquireLock(project.dir, { ...QA_LOCK, waitMs: 0, env: {} })

    expect(held).not.toBeNull()

    const pending = startGate(
      process.execPath,
      [entryPath, 'subagent-qa'],
      gateEnv({ CLAUDE_PROJECT_DIR: project.dir, CLAUDE_HOOK_LOCK_WAIT_MS: '10000' }),
    )

    try {
      // Long enough that the gate is provably inside its acquire loop, well under the wait budget.
      await sleep(400)
      releaseLock(held)

      const res = await pending

      expect(res.stderr, 'the gate must have waited, then run qa').toMatch(/QUEUED_QA_RAN/)
      expect(res.status).toBe(2)
    } finally {
      project.cleanup()
    }
  })

  // The edit-check lane holds a lock in the same directory on a root-level edit; a shared filename
  // would let a prettier stage refuse a task completion.
  it('is not refused while edit-check holds its lock in the same directory', () => {
    const project = makeScratchProject('echo QA_RAN_BESIDE_THE_EDIT_LOCK && exit 1')
    const editLock = acquireLock(project.dir, { ...EDIT_LOCK, waitMs: 0, env: {} })

    expect(editLock).not.toBeNull()

    try {
      const res = runGateSync(entryPath, gateEnv({ CLAUDE_PROJECT_DIR: project.dir }))

      expect(res.stderr, 'the edit lock and the qa lock must be independent files').toMatch(
        /QA_RAN_BESIDE_THE_EDIT_LOCK/,
      )
    } finally {
      releaseLock(editLock)
      project.cleanup()
    }
  })

  // The env seam overrides the option, so the behaviour cases cannot see the SOURCE default; a
  // regression to `waitMs: 0` would pass them both.
  it('queues on a busy lock: its waitMs is positive, never 0', () => {
    expect(QA_LOCK.waitMs).toBeGreaterThan(0)
  })

  // The CLASS behind the legacy C1 incident (a live gate holds the lock at the repo root, so a
  // root-level acquire in a test fails its own precondition). Scans, so a new file cannot slip by.
  it('no test acquires the gate lock at the checkout root', () => {
    const sources = (readdirSync(CLAUDE_HOOKS_DIR, { recursive: true }) as string[]).filter((name) => {
      return name.includes('__tests__') && name.endsWith('.ts')
    })

    for (const file of sources) {
      const source = readFileSync(join(CLAUDE_HOOKS_DIR, file), 'utf8')
      const offenders = [...source.matchAll(/acquireLock\(\s*(?:REPO_ROOT|CLI_ROOT|process\.cwd\(\))/g)]

      expect(offenders, `${file} acquires a lock at the checkout root — use makeScratchProject()`).toEqual([])
    }
  })
})

describe('subagent-qa wait log', { timeout: 60_000 }, () => {
  it('logs a start and an end record with the qa outcome, stamped impl and cliVersion', () => {
    for (const [script, outcome] of [
      ['exit 0', 'ran'],
      ['exit 1', 'failed'],
    ] as const) {
      const project = makeScratchProject(script)
      const logDir = freshLogDir()

      try {
        runGateSync(entryPath, gateEnv({ CLAUDE_PROJECT_DIR: project.dir, CLAUDE_HOOK_LOG_DIR: logDir }))
        const [start, end] = readWaits(logDir)

        expect(start).toMatchObject({ event: 'start', lock: true, impl: 'cli', cliVersion: packageJson.version })
        expect(Number.isInteger(start!.waitedMs)).toBe(true)
        expect(end).toMatchObject({ event: 'end', id: start!.id, outcome, orphans: 0, impl: 'cli' })
      } finally {
        rmSync(logDir, { recursive: true, force: true })
        project.cleanup()
      }
    }
  })

  it('records a skipped gate in the log, not only on stderr', () => {
    const project = makeScratchProject('exit 1')
    const logDir = freshLogDir()
    const held = acquireLock(project.dir, { ...QA_LOCK, waitMs: 0, env: {} })

    try {
      runGateSync(
        entryPath,
        gateEnv({ CLAUDE_PROJECT_DIR: project.dir, CLAUDE_HOOK_LOCK_WAIT_MS: '0', CLAUDE_HOOK_LOG_DIR: logDir }),
      )

      expect(
        readWaits(logDir).map(({ event, outcome, lock }) => {
          return [event, outcome ?? lock]
        }),
      ).toEqual([
        ['start', false],
        ['end', 'skipped'],
      ])
    } finally {
      releaseLock(held)
      rmSync(logDir, { recursive: true, force: true })
      project.cleanup()
    }
  })

  it('never lets an unwritable wait log stop the gate from running qa', () => {
    const project = makeScratchProject('echo QA_RAN_WITHOUT_LOG && exit 1')
    const blocker = join(project.dir, 'not-a-dir')

    writeFileSync(blocker, '')

    try {
      const res = runGateSync(
        entryPath,
        gateEnv({ CLAUDE_PROJECT_DIR: project.dir, CLAUDE_HOOK_LOG_DIR: join(blocker, 'waits') }),
      )

      expect(res.status, 'qa still ran and its failure still blocks').toBe(2)
      expect(res.stderr).toMatch(/QA_RAN_WITHOUT_LOG/)
      expect(res.stderr, 'the lost record is reported').toMatch(/wait log not written/)
    } finally {
      project.cleanup()
    }
  })

  // A gate spawned without the scratch dir would append test runs to the user's real log.
  it('points every gate this suite spawns at a scratch wait log', () => {
    expect(SCRATCH_LOG_DIR).not.toContain(join('.cache', 'claude-hooks'))
    expect(gateEnv().CLAUDE_HOOK_LOG_DIR).toBe(SCRATCH_LOG_DIR)

    // Every spawn of the lane goes through `runGateSync`/`startGate` with a `gateEnv()` env.
    const sources = (readdirSync(CLAUDE_HOOKS_DIR, { recursive: true }) as string[]).filter((name) => {
      return name.includes('__tests__') && name.endsWith('.test.ts')
    })

    for (const file of sources) {
      const source = readFileSync(join(CLAUDE_HOOKS_DIR, file), 'utf8')

      for (const call of source.matchAll(/\b(?:runGateSync|startGate)\(/g)) {
        expect(source.slice(call.index, call.index + 300), `${file} spawns a gate without gateEnv()`).toMatch(
          /gateEnv\(/,
        )
      }
    }
  })
})

describe('subagent-qa deadline', { timeout: 60_000 }, () => {
  // AC 8. The lane table owns the cap; the settings reader (below) can only lower it for one run.
  it('leaves the harness room: 1800 s minus margin minus grace', () => {
    expect(laneSpec('subagent-qa').timeout).toBe(SUBAGENT_QA_TIMEOUT_S)
    expect(HARNESS_MS).toBe(SUBAGENT_QA_TIMEOUT_S * 1000)
    expect(QA_DEADLINE_MS).toBe(1_770_000)
    expect(MARGIN_MS).toBe(20_000)
    expect(GRACE_MS).toBe(10_000)
    expect(QA_DEADLINE_MS).toBe(HARNESS_MS - MARGIN_MS - GRACE_MS)
    expect(QA_DEADLINE_MS + GRACE_MS).toBeLessThan(HARNESS_MS)
  })

  // Seams, not switches: neither can turn the gate into an instant allow.
  it('floors the deadline and grace seams', () => {
    expect(resolveQaTimings({})).toEqual({ deadlineMs: QA_DEADLINE_MS, graceMs: GRACE_MS })

    expect(resolveQaTimings({ CLAUDE_HOOK_QA_DEADLINE_MS: '0', CLAUDE_HOOK_QA_GRACE_MS: '0' })).toEqual({
      deadlineMs: 1000,
      graceMs: 100,
    })

    expect(resolveQaTimings({ CLAUDE_HOOK_QA_DEADLINE_MS: '-5', CLAUDE_HOOK_QA_GRACE_MS: '50' })).toEqual({
      deadlineMs: 1000,
      graceMs: 100,
    })

    expect(resolveQaTimings({ CLAUDE_HOOK_QA_DEADLINE_MS: '4000', CLAUDE_HOOK_QA_GRACE_MS: '500' })).toEqual({
      deadlineMs: 4000,
      graceMs: 500,
    })
  })

  it('stops a qa past the deadline with its whole tree, logs it, and does not block', () => {
    const project = makeHangingProject({ withGrandchild: true })
    const logDir = freshLogDir()

    try {
      const res = runGateSync(
        entryPath,
        gateEnv({
          CLAUDE_PROJECT_DIR: project.dir,
          CLAUDE_HOOK_LOG_DIR: logDir,
          CLAUDE_HOOK_QA_DEADLINE_MS: '4000',
          CLAUDE_HOOK_QA_GRACE_MS: '500',
        }),
      )

      const pids = project.pids()

      expect(pids, 'precondition: qa and its own-group task both started').toHaveLength(2)
      expect(res.status, 'a qa the gate had to stop says nothing about the task').toBe(0)
      expect(res.stderr).toMatch(/qa was stopped \(timeout\)/)
      expect(pids.filter(hasLiveProcess), 'no process from the qa tree may outlive the gate').toEqual([])

      const end = readWaits(logDir).find(({ event }) => {
        return event === 'end'
      })

      expect(end?.outcome).toBe('timeout')
      expect(end?.orphans, 'the own-group task had to be reaped individually').toBeGreaterThanOrEqual(1)
    } finally {
      killAll(project.pids())
      rmSync(logDir, { recursive: true, force: true })
      project.cleanup()
    }
  })

  // `detached` means qa no longer dies with the gate, so the gate must pass interrupts on.
  it.each(['SIGTERM', 'SIGINT', 'SIGHUP'] as const)('forwards %s to qa instead of orphaning it', async (signal) => {
    const project = makeHangingProject({ withGrandchild: false })
    const logDir = freshLogDir()

    try {
      const pending = startGate(
        process.execPath,
        [entryPath, 'subagent-qa'],
        gateEnv({ CLAUDE_PROJECT_DIR: project.dir, CLAUDE_HOOK_LOG_DIR: logDir, CLAUDE_HOOK_QA_GRACE_MS: '500' }),
      )

      await waitFor(() => {
        return project.pids().length > 0
      }, 10_000)

      expect(project.pids(), 'precondition: qa is running').toHaveLength(1)

      pending.kill(signal)
      const res = await pending

      expect(res.status).toBe(0)
      expect(project.pids().filter(hasLiveProcess), 'qa must not outlive the gate').toEqual([])

      expect(
        readWaits(logDir).find(({ event }) => {
          return event === 'end'
        })?.outcome,
      ).toBe('interrupted')
    } finally {
      killAll(project.pids())
      rmSync(logDir, { recursive: true, force: true })
      project.cleanup()
    }
  })

  // AC 9. A qa queued behind busy heavy slots is slow, not broken: at the deadline the gate stops it
  // and allows, even when the stopped qa exits non-zero on the way down.
  it('allows a qa still waiting at the deadline, never blocks on it', () => {
    const project = makeScratchProject('node wait-for-slot.mjs')
    const logDir = freshLogDir()

    writeFileSync(
      join(project.dir, 'wait-for-slot.mjs'),
      `
      console.log('ik-heavy: waiting for a heavy slot (3/3 busy)');
      process.on('SIGINT', () => process.exit(1));
      setInterval(() => {}, 1000);
      `,
    )

    try {
      const res = runGateSync(
        entryPath,
        gateEnv({
          CLAUDE_PROJECT_DIR: project.dir,
          CLAUDE_HOOK_LOG_DIR: logDir,
          CLAUDE_HOOK_QA_DEADLINE_MS: '3000',
          CLAUDE_HOOK_QA_GRACE_MS: '500',
        }),
      )

      expect(res.status, 'slow or waiting is never a block').toBe(0)
      expect(res.stderr).not.toMatch(/QA failed/)
      expect(res.stderr).toMatch(/qa was stopped \(timeout\)/)

      expect(
        readWaits(logDir).find(({ event }) => {
          return event === 'end'
        })?.outcome,
      ).toBe('timeout')
    } finally {
      rmSync(logDir, { recursive: true, force: true })
      project.cleanup()
    }
  })

  // The window between qa's exit and its pipes closing: a child still holding stdout keeps `close`
  // away, and a deadline landing there used to relabel a finished, FAILED qa as stopped and allow it.
  it('still blocks a qa that fails just before the deadline', async () => {
    const project = makeScratchProject('node fail-late.mjs')
    const go = join(project.dir, 'go')
    const running = join(project.dir, 'running')

    writeFileSync(
      join(project.dir, 'fail-late.mjs'),
      `
      import { spawn } from 'node:child_process';
      import { existsSync, writeFileSync } from 'node:fs';
      const holder = spawn('sleep', ['10'], { stdio: ['ignore', 'inherit', 'inherit'] });
      holder.unref();
      writeFileSync(${JSON.stringify(running)}, String(holder.pid));
      const poll = setInterval(() => {
        if (!existsSync(${JSON.stringify(go)})) return;
        clearInterval(poll);
        console.log('LATE_QA_FAILED');
        process.exit(1);
      }, 20);
      `,
    )

    try {
      const startedAt = Date.now()

      const pending = startGate(
        process.execPath,
        [entryPath, 'subagent-qa'],
        gateEnv({
          CLAUDE_PROJECT_DIR: project.dir,
          CLAUDE_HOOK_QA_DEADLINE_MS: '4000',
          CLAUDE_HOOK_QA_GRACE_MS: '500',
        }),
      )

      await waitFor(() => {
        return existsSync(running)
      }, 3000)

      expect(existsSync(running), 'precondition: qa is running well before the deadline').toBe(true)
      // qa exits ~500 ms before the deadline; the sleeping child holds the pipes well past it.
      await sleep(Math.max(0, 3500 - (Date.now() - startedAt)))
      writeFileSync(go, '')

      const res = await pending

      expect(res.status, 'a qa that finished and failed must block, deadline or not').toBe(2)
      expect(res.stderr).toMatch(/LATE_QA_FAILED/)
      expect(res.stderr).not.toMatch(/qa was stopped/)
    } finally {
      // The pipe holder outlives a correct gate on purpose; it is this test's to clean up.
      if (existsSync(running)) killAll([Number(readFileSync(running, 'utf8'))])
      project.cleanup()
    }
  })
})

// The settings reader `harness-budget.ts` brings back on purpose: `ik-hook` auto-updates, but a repo's
// settings change only through `ik audit --fix --root`, so a 1800 s gate under a 600 s entry is the
// normal consumer state. Real files in a scratch project and a scratch HOME; nothing is faked.
describe('subagent-qa harness budget (mixed-version guard)', { timeout: 60_000 }, () => {
  const LAUNCHER_FORM =
    'if command -v node >/dev/null 2>&1; then node "$CLAUDE_PROJECT_DIR"/.claude/hooks/ik-hook-launcher.mjs subagent-qa; s=$?; else s=127; fi; exit "$s"'

  interface Scratch {
    project: string
    home: string
    write: (where: 'settings' | 'local' | 'home', content: unknown) => void
    cleanup: () => void
  }

  const scratch = (projectDir?: string): Scratch => {
    const root = mkdtempSync(join(tmpdir(), 'ik-hook-budget-'))
    const project = projectDir ?? join(root, 'project')
    const home = join(root, 'home')

    const files = {
      settings: join(project, '.claude', 'settings.json'),
      local: join(project, '.claude', 'settings.local.json'),
      home: join(home, '.claude', 'settings.json'),
    }

    mkdirSync(join(project, '.claude'), { recursive: true })
    mkdirSync(join(home, '.claude'), { recursive: true })

    return {
      project,
      home,
      write: (where, content) => {
        writeFileSync(files[where], typeof content === 'string' ? content : JSON.stringify(content, null, 2))
      },
      cleanup: () => {
        rmSync(root, { recursive: true, force: true })
      },
    }
  }

  const stopHooks = (...entries: Record<string, unknown>[]): unknown => {
    return { permissions: { allow: [] }, hooks: { SubagentStop: [{ hooks: entries }] } }
  }

  const entry = (command: string, timeout?: number): Record<string, unknown> => {
    return timeout === undefined ? { type: 'command', command } : { type: 'command', command, timeout }
  }

  it('settings at 600 s give a 570 s deadline', () => {
    const dir = scratch()

    try {
      dir.write('settings', stopHooks(entry('ik-hook subagent-qa', 600)))

      const harnessS = effectiveHarnessTimeoutS(dir.project, dir.home)

      expect(harnessS).toBe(600)
      expect(resolveQaTimings({}, harnessS * 1000).deadlineMs).toBe(570_000)
    } finally {
      dir.cleanup()
    }
  })

  it('matches the bare and the launcher form, in every one of the three files', () => {
    const dir = scratch()

    try {
      dir.write('home', stopHooks(entry(LAUNCHER_FORM, 900)))
      expect(effectiveHarnessTimeoutS(dir.project, dir.home), 'launcher form in ~/.claude').toBe(900)

      dir.write('local', stopHooks(entry('ik-hook subagent-qa', 700)))
      expect(effectiveHarnessTimeoutS(dir.project, dir.home), 'bare form in settings.local.json').toBe(700)

      dir.write('settings', stopHooks(entry(LAUNCHER_FORM, 650)))
      expect(effectiveHarnessTimeoutS(dir.project, dir.home), 'launcher form in settings.json').toBe(650)
    } finally {
      dir.cleanup()
    }
  })

  it('takes the minimum over duplicates, within a file and across the files', () => {
    const dir = scratch()

    try {
      dir.write('settings', stopHooks(entry('ik-hook subagent-qa', 1800), entry(LAUNCHER_FORM, 1200)))
      dir.write('local', stopHooks(entry('ik-hook subagent-qa', 1500)))
      dir.write('home', stopHooks(entry('ik-hook subagent-qa', 1800)))

      expect(effectiveHarnessTimeoutS(dir.project, dir.home)).toBe(1200)
    } finally {
      dir.cleanup()
    }
  })

  it('uses the full 1800 s only when every entry carries it, and never more', () => {
    const dir = scratch()

    try {
      dir.write('settings', stopHooks(entry('ik-hook subagent-qa', 1800)))
      expect(effectiveHarnessTimeoutS(dir.project, dir.home)).toBe(SUBAGENT_QA_TIMEOUT_S)
      expect(resolveQaTimings({}, SUBAGENT_QA_TIMEOUT_S * 1000).deadlineMs).toBe(QA_DEADLINE_MS)

      dir.write('settings', stopHooks(entry('ik-hook subagent-qa', 3600)))
      expect(effectiveHarnessTimeoutS(dir.project, dir.home), 'capped at the lane-table value').toBe(1800)
    } finally {
      dir.cleanup()
    }
  })

  it('counts an entry with no timeout as 600 s', () => {
    const dir = scratch()

    try {
      dir.write('settings', stopHooks(entry('ik-hook subagent-qa', 1800)))
      dir.write('home', stopHooks(entry('ik-hook subagent-qa')))

      expect(effectiveHarnessTimeoutS(dir.project, dir.home)).toBe(HARNESS_DEFAULT_TIMEOUT_S)
      expect(HARNESS_DEFAULT_TIMEOUT_S).toBe(600)
    } finally {
      dir.cleanup()
    }
  })

  it('gives 600 s with no matching entry, including a longer lane name and no files at all', () => {
    const dir = scratch()

    try {
      expect(effectiveHarnessTimeoutS(dir.project, dir.home), 'no settings file anywhere').toBe(600)

      dir.write('settings', stopHooks(entry('ik-hook subagent-qa-next', 1800), entry('ik-hook edit-check', 1800)))
      expect(effectiveHarnessTimeoutS(dir.project, dir.home)).toBe(600)
    } finally {
      dir.cleanup()
    }
  })

  it('gives 600 s when a file is malformed, even beside an 1800 s entry', () => {
    const dir = scratch()

    try {
      dir.write('settings', stopHooks(entry('ik-hook subagent-qa', 1800)))
      dir.write('local', '{ "hooks": ')

      expect(effectiveHarnessTimeoutS(dir.project, dir.home)).toBe(600)
    } finally {
      dir.cleanup()
    }
  })

  it.each(['a directory', 'mode 000'] as const)('gives 600 s when a file is unreadable (%s)', (shape) => {
    const dir = scratch()
    const homeSettings = join(dir.home, '.claude', 'settings.json')

    try {
      dir.write('settings', stopHooks(entry('ik-hook subagent-qa', 1800)))

      if (shape === 'a directory') {
        mkdirSync(homeSettings)
      } else {
        dir.write('home', stopHooks(entry('ik-hook subagent-qa', 1800)))
        chmodSync(homeSettings, 0o000)
      }

      expect(effectiveHarnessTimeoutS(dir.project, dir.home)).toBe(600)
    } finally {
      if (shape === 'mode 000') chmodSync(homeSettings, 0o600)
      dir.cleanup()
    }
  })

  // The real gate, through the built bin: HOME points at the scratch home, and the `start` record
  // carries the deadline the run budgeted.
  it.each([
    { name: 'a 600 s launcher entry in ~/.claude beside an 1800 s project entry', home: 600, deadlineMs: 570_000 },
    { name: 'only the regenerated 1800 s project entry', home: null, deadlineMs: 1_770_000 },
  ])('budgets the spawned gate from the settings: $name', ({ home, deadlineMs }) => {
    const project = makeScratchProject('exit 0')
    const dir = scratch(project.dir)
    const logDir = freshLogDir()

    try {
      dir.write('settings', stopHooks(entry('ik-hook subagent-qa', 1800)))
      if (home !== null) dir.write('home', stopHooks(entry(LAUNCHER_FORM, home)))

      const res = runGateSync(
        entryPath,
        gateEnv({ CLAUDE_PROJECT_DIR: project.dir, HOME: dir.home, CLAUDE_HOOK_LOG_DIR: logDir }),
      )

      expect(res.status, res.stderr).toBe(0)

      expect(
        readWaits(logDir).find(({ event }) => {
          return event === 'start'
        })?.deadlineMs,
      ).toBe(deadlineMs)
    } finally {
      rmSync(logDir, { recursive: true, force: true })
      dir.cleanup()
      project.cleanup()
    }
  })

  it('budgets the spawned gate at 570 s when no settings file names the lane', () => {
    const project = makeScratchProject('exit 0')
    const dir = scratch(project.dir)
    const logDir = freshLogDir()

    try {
      const res = runGateSync(
        entryPath,
        gateEnv({ CLAUDE_PROJECT_DIR: project.dir, HOME: dir.home, CLAUDE_HOOK_LOG_DIR: logDir }),
      )

      expect(res.status, res.stderr).toBe(0)

      expect(
        readWaits(logDir).find(({ event }) => {
          return event === 'start'
        })?.deadlineMs,
      ).toBe(570_000)
    } finally {
      rmSync(logDir, { recursive: true, force: true })
      dir.cleanup()
      project.cleanup()
    }
  })
})

describe('lock call sites (successor of the settings.json staleMs reader)', () => {
  // PER CALL SITE, not global: quantifying over constants passes while a 600 s site sits on a 120 s
  // staleMs. Each site spreads its lane's exported lock constant, so the constant IS the site.
  const SITES = { 'edit-check': EDIT_LOCK, 'subagent-qa': QA_LOCK } as const

  it('every acquireLock call site has staleMs above its own lane timeout', () => {
    // DISCOVERED, never hardcoded: a fixed list lets a new call site pass in silence.
    const sources = (readdirSync(CLAUDE_HOOKS_DIR, { recursive: true }) as string[]).filter((name) => {
      return name.endsWith('.ts') && !name.includes('__tests__') && name !== 'lock.ts'
    })

    const found: string[] = []

    for (const file of sources) {
      const source = readFileSync(join(CLAUDE_HOOKS_DIR, file), 'utf8')

      for (const call of source.matchAll(/\bacquireLock\(/g)) {
        const spread = /\.\.\.(EDIT_LOCK|QA_LOCK)\b/.exec(source.slice(call.index, call.index + 200))

        expect(spread, `${file}: an acquireLock call site must spread its lane's lock constant`).not.toBeNull()
        found.push(spread![1]!)
      }
    }

    // A tripwire, not a bound: a new call site must be a conscious act that updates this list.
    expect(found.sort()).toEqual(['EDIT_LOCK', 'QA_LOCK'])

    for (const [lane, lock] of Object.entries(SITES)) {
      const timeout = laneSpec(lane as keyof typeof SITES).timeout

      expect(timeout, `${lane} must declare a harness timeout in the lane table`).not.toBeNull()
      expect(lock.staleMs, `${lane}: staleMs must exceed its OWN harness timeout`).toBeGreaterThan(timeout! * 1000)
    }

    expect(QA_LOCK.staleMs).toBe(2_100_000)
  })
})
