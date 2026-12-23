import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'

import type { RunResult } from '../../../../__tests__/helpers/hook-harness'

/**
 * `qa` runs this suite from inside a real gate, so a gate spawned here without it would append test
 * runs to the user's real wait log and skew the skip rate the log exists to measure.
 */
export const SCRATCH_LOG_DIR = mkdtempSync(join(tmpdir(), 'ik-hook-waits-'))

/**
 * The child env every gate in these tests gets: the parent's, minus every `CLAUDE_HOOK_*` seam and
 * `CLAUDE_PROJECT_DIR` it may carry (under a real gate it carries `CLAUDE_HOOK_QA_NESTED=1`, and the
 * gate would no-op), plus the scratch wait log. `PATH` is kept: the gate spawns the real `pnpm`.
 */
export const gateEnv = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => {
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => {
      return !name.startsWith('CLAUDE_HOOK_') && name !== 'CLAUDE_PROJECT_DIR'
    }),
  )

  return { ...inherited, CLAUDE_HOOK_LOG_DIR: SCRATCH_LOG_DIR, ...extra }
}

/** A `SubagentStop` with no transcript path: the gate cannot tell what the subagent did, so it runs. */
export const STOP_EVENT = JSON.stringify({ hook_event_name: 'SubagentStop', agent_type: 'executor' })

export interface ScratchProject {
  dir: string
  cleanup: () => void
}

/**
 * MUST carry its own package.json: `pnpm run qa` walks upward, so a bare directory inside a checkout
 * would find that checkout's script and launch the full-monorepo run these tests exist to avoid.
 */
export const makeScratchProject = (qaScript: string): ScratchProject => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ik-hook-qa-')))

  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({ name: 'tmp-qa', version: '0.0.0', scripts: { qa: qaScript } }),
  )

  return {
    dir,
    cleanup: () => {
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

export const freshLogDir = (): string => {
  return join(tmpdir(), `ik-hook-gate-waits-${randomUUID()}`)
}

export const readWaits = (dir: string): Record<string, unknown>[] => {
  const path = join(dir, 'waits.jsonl')

  if (!existsSync(path)) return []

  return readFileSync(path, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      return JSON.parse(line) as Record<string, unknown>
    })
}

export const hasLiveProcess = (pid: number): boolean => {
  try {
    process.kill(pid, 0)

    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

export const killAll = (pids: number[]): void => {
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // Already gone.
    }
  }
}

export interface HangingProject extends ScratchProject {
  pids: () => number[]
}

/**
 * A qa leader that ignores nothing, plus (optionally) a grandchild in ITS OWN process group that
 * ignores SIGINT: the shape of turbo's tasks, which a group signal to qa never reaches.
 */
export const makeHangingProject = ({ withGrandchild }: { withGrandchild: boolean }): HangingProject => {
  const project = makeScratchProject('node hang.mjs')
  const pidFile = join(project.dir, 'pids')

  writeFileSync(
    join(project.dir, 'hang.mjs'),
    `
    import { spawn } from 'node:child_process';
    import { appendFileSync } from 'node:fs';
    appendFileSync(${JSON.stringify(pidFile)}, process.pid + '\\n');
    if (${withGrandchild}) {
      const task = spawn(process.execPath, ['-e', "process.on('SIGINT', () => {}); setInterval(() => {}, 1000)"], {
        detached: true,
        stdio: 'ignore',
      });
      appendFileSync(${JSON.stringify(pidFile)}, task.pid + '\\n');
    }
    setInterval(() => {}, 1000);
    `,
  )

  return {
    ...project,
    pids: () => {
      return existsSync(pidFile) ? readFileSync(pidFile, 'utf8').split('\n').filter(Boolean).map(Number) : []
    },
  }
}

/** `ik-hook subagent-qa` from the built entry, run to completion. */
export const runGateSync = (entryPath: string, env: NodeJS.ProcessEnv, input = STOP_EVENT): RunResult => {
  const result = spawnSync(process.execPath, [entryPath, 'subagent-qa'], {
    input,
    encoding: 'utf8',
    env,
    timeout: 120_000,
  })

  return { status: result.status, signal: result.signal, stdout: result.stdout, stderr: result.stderr }
}

export interface PendingGate extends Promise<RunResult> {
  pid: number
  kill: (signal: NodeJS.Signals) => void
}

/**
 * The async twin, for cases that must act WHILE the gate runs. `command` is node on the built entry,
 * or an `ik-hook` shim that execs it.
 */
export const startGate = (command: string, args: string[], env: NodeJS.ProcessEnv, input = STOP_EVENT): PendingGate => {
  const child = spawn(command, args, { env })
  let stdout = ''
  let stderr = ''

  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    stdout += chunk
  })

  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr += chunk
  })

  child.stdin.end(input)

  const done = new Promise<RunResult>((resolveRun) => {
    child.on('close', (status, signal) => {
      resolveRun({ status, signal, stdout, stderr })
    })
  })

  return Object.assign(done, {
    pid: child.pid!,
    kill: (signal: NodeJS.Signals) => {
      child.kill(signal)
    },
  })
}

export const sleep = (ms: number): Promise<void> => {
  return new Promise((resolveSleep) => {
    setTimeout(resolveSleep, ms)
  })
}

export const waitFor = async (condition: () => boolean, ms: number): Promise<void> => {
  const until = Date.now() + ms

  while (!condition() && Date.now() < until) await sleep(50)
}
