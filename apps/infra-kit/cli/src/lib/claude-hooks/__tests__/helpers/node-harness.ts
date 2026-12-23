// The half of the hook test harness that loads under plain `node`, through Node's type stripping: the
// publish smoke (`scripts/claude-hooks/smoke-hooks.mjs`), `mutate:deploy` and the protocol-line
// capture import this file directly, with no build and no vitest. So it may import Node builtins
// ONLY — a relative import would need a `.ts` suffix, which this package's tsconfig refuses — and may
// use only erasable TypeScript (no enums, no parameter properties).
import { spawn } from 'node:child_process'
import { chmodSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import process from 'node:process'

export interface RunResult {
  status: number | null
  signal: NodeJS.Signals | null
  stdout: string
  stderr: string
}

/**
 * `spawnSync` with a promise, so a suite can run hundreds of hook subprocesses in parallel. The env is
 * exactly `options.env`: nothing from the test runner's shell leaks into a verdict.
 */
export const spawnAsync = (
  command: string,
  args: readonly string[],
  options: { input: string; env: NodeJS.ProcessEnv; cwd?: string },
): Promise<RunResult> => {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { env: options.env, cwd: options.cwd, stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''

    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk
    })

    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr += chunk
    })

    child.on('error', reject)

    child.on('close', (status, signal) => {
      resolvePromise({ status, signal, stdout, stderr })
    })

    // A hook that exits before reading its stdin closes the pipe; that is its verdict, not a test error.
    child.stdin.on('error', () => {})
    child.stdin.end(options.input)
  })
}

/** Runs `task` over `items` with at most `limit` in flight, results in input order. */
export const mapLimit = async <T, R>(
  items: readonly T[],
  limit: number,
  task: (item: T) => Promise<R>,
): Promise<R[]> => {
  const results: R[] = Array.from({ length: items.length })

  const queue = items.map((item, index) => {
    return { item, index }
  })

  const worker = async (): Promise<void> => {
    let next = queue.shift()

    while (next !== undefined) {
      results[next.index] = await task(next.item)
      next = queue.shift()
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, () => {
      return worker()
    }),
  )

  return results
}

/** The PreToolUse deny JSON a launcher or guard prints, or `null` when stdout is not one. */
export const parseDeny = (stdout: string): { reason: string } | null => {
  try {
    const output = JSON.parse(stdout) as {
      hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string }
    }

    if (output.hookSpecificOutput?.permissionDecision !== 'deny') return null

    return { reason: output.hookSpecificOutput.permissionDecisionReason ?? '' }
  } catch {
    return null
  }
}

export const protocolLine = (lane: string, decision: string, reason = ''): string => {
  return JSON.stringify({ ikHook: 1, lane, decision, reason })
}

// ---------------------------------------------------------------------------------------------------
// The frozen verdict corpus (plan AC1). One comparer for the vitest parity suite, the publish smoke and
// the deploy mutation run: a second copy would drift, and a drifted comparer passes silently.

export const FIXTURES_DIR = resolve(import.meta.dirname, '..', '__fixtures__')
export const CORPUS_PATH = join(FIXTURES_DIR, 'verdict-corpus.json')

export const CLOSED_LANES: ReadonlySet<string> = new Set(['bash-deploy', 'edit-protect'])

export interface LaneRecord {
  exit: number
  verdict: string
  stdout: unknown
  stderr: string
}

export interface CorpusRow {
  tool: string
  input: Record<string, string>
  lanes: Record<string, LaneRecord>
  /**
   * A declared delta from the frozen record. `protected-base`: the anchored `.claude/hooks/` block.
   * `bare-env-time`: the deploy lane allows a bare `env` / `time`. `deploy-workflow-run`: it denies a
   * `gh workflow run` that names a deploy workflow. The Bash deltas touch the deploy lane only.
   */
  expectChange?: 'protected-base' | 'bare-env-time' | 'deploy-workflow-run' | 'worktree-advice'
  /** With a Bash `expectChange`: the record that replaces the frozen one, per changed lane. */
  after?: Record<string, LaneRecord>
}

export interface Corpus {
  header: { rowCount: number; bashRows: number; editRows: number }
  rows: CorpusRow[]
}

export const loadCorpus = (): Corpus => {
  return JSON.parse(readFileSync(CORPUS_PATH, 'utf8')) as Corpus
}

/** `<project>`, `<home>` and `<other>` mapped to the directories of one run. */
export type CorpusRoots = Record<string, string>

export interface CorpusJob {
  row: CorpusRow
  lane: string
  record: LaneRecord
}

export const corpusJobs = (
  corpus: Corpus,
  keep: (lane: string) => boolean = () => {
    return true
  },
): CorpusJob[] => {
  return corpus.rows.flatMap((row) => {
    return Object.entries(row.lanes)
      .filter(([lane]) => {
        return keep(lane)
      })
      .map(([lane, record]) => {
        return { row, lane, record }
      })
  })
}

export const expandText = (roots: CorpusRoots, text: string): string => {
  return Object.entries(roots).reduce((acc, [placeholder, root]) => {
    return acc.replaceAll(placeholder, root)
  }, text)
}

const expandValue = (roots: CorpusRoots, value: unknown): unknown => {
  return typeof value === 'string' ? expandText(roots, value) : JSON.parse(expandText(roots, JSON.stringify(value)))
}

/** The hook event a corpus row stands for, with this run's directories substituted. */
export const corpusEvent = (roots: CorpusRoots, row: CorpusRow): string => {
  return expandText(roots, JSON.stringify({ tool_name: row.tool, tool_input: row.input }))
}

const parsedStdout = (stdout: string): unknown => {
  if (stdout === '') return ''

  try {
    return JSON.parse(stdout)
  } catch {
    return stdout
  }
}

export interface Mismatch {
  lane: string
  input: Record<string, string>
  expected: unknown
  actual: unknown
}

/** `null` when the run produced exactly the frozen harness output for this row and lane. */
export const compareRun = (roots: CorpusRoots, job: CorpusJob, actual: RunResult): Mismatch | null => {
  const { row, lane } = job
  // A declared Bash delta keeps the frozen record beside the one that replaced it.
  const record = row.after?.[lane] ?? job.record
  const got = { exit: actual.status, stdout: parsedStdout(actual.stdout), stderr: actual.stderr }

  // The declared delta (plan AC1): today's allow becomes the anchored protected-base block.
  const want =
    row.expectChange === 'protected-base'
      ? {
          exit: 2,
          stdout: '',
          stderr: `Blocked: ${expandText(roots, row.input.file_path ?? '')} is a protected file\n`,
        }
      : { exit: record.exit, stdout: expandValue(roots, record.stdout), stderr: expandText(roots, record.stderr) }

  return JSON.stringify(got) === JSON.stringify(want) ? null : { lane, input: row.input, expected: want, actual: got }
}

/** Every job run through `runLane`, and the rows that differ from the frozen record. */
export const runCorpus = async (options: {
  roots: CorpusRoots
  jobs: readonly CorpusJob[]
  concurrency: number
  runLane: (lane: string, event: string) => Promise<RunResult>
}): Promise<Mismatch[]> => {
  const results = await mapLimit(options.jobs, options.concurrency, async (job) => {
    return compareRun(options.roots, job, await options.runLane(job.lane, corpusEvent(options.roots, job.row)))
  })

  return results.filter((mismatch): mismatch is Mismatch => {
    return mismatch !== null
  })
}

// ---------------------------------------------------------------------------------------------------
// Launcher compatibility (plan AC13), both directions.

export const LAUNCHERS_DIR = join(FIXTURES_DIR, 'launchers')
export const PROTOCOL_LINES_PATH = join(FIXTURES_DIR, 'protocol-lines.v1.json')

/**
 * Every launcher revision that has shipped, oldest first: `__fixtures__/launchers/r<N>.mjs`. A
 * HOOKS_REVISION bump ADDS a file (a byte copy of the new launcher) and a row in
 * `released-revisions.ts`; it never edits an old one, because repos keep running the old bytes.
 */
export const recordedLaunchers = (): { revision: number; path: string }[] => {
  return readdirSync(LAUNCHERS_DIR)
    .map((file) => {
      return { file, match: /^r(\d+)\.mjs$/.exec(file) }
    })
    .filter(({ match }) => {
      return match !== null
    })
    .map(({ file, match }) => {
      return { revision: Number(match![1]), path: join(LAUNCHERS_DIR, file) }
    })
    .sort((left, right) => {
      return left.revision - right.revision
    })
}

export interface ProtocolCase {
  name: string
  lane: 'bash-deploy' | 'edit-protect'
  event: string
}

/**
 * The closed-lane outcomes the capture script records: every decision each closed lane can emit, a
 * policy verdict and a fail-closed one. Path-free, and run with no CLAUDE_PROJECT_DIR, so the bytes
 * are the same on every machine.
 */
export const PROTOCOL_CASES: readonly ProtocolCase[] = [
  { name: 'allow', lane: 'bash-deploy', event: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'ls' } }) },
  {
    name: 'deny on policy',
    lane: 'bash-deploy',
    event: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'gh run rerun 1' } }),
  },
  { name: 'deny on a malformed event', lane: 'bash-deploy', event: '{bad json' },
  {
    name: 'allow',
    lane: 'edit-protect',
    event: JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: 'src/index.ts' } }),
  },
  {
    name: 'block on policy',
    lane: 'edit-protect',
    event: JSON.stringify({ tool_name: 'Write', tool_input: { file_path: 'pnpm-lock.yaml' } }),
  },
  { name: 'block on a malformed event', lane: 'edit-protect', event: '{bad json' },
]

export interface FrozenOutput {
  status: number
  stdout: string
  stderr: string
}

export interface FrozenProtocolCase extends ProtocolCase {
  /** What that release's `ik-hook <lane>` printed. */
  bin: FrozenOutput
  /** What the launcher handed the harness for it. */
  harness: FrozenOutput
}

export interface ProtocolLinesFixture {
  header: Record<string, string>
  cases: FrozenProtocolCase[]
}

export const loadProtocolLines = (path: string = PROTOCOL_LINES_PATH): ProtocolLinesFixture => {
  return JSON.parse(readFileSync(path, 'utf8')) as ProtocolLinesFixture
}

/** Makes `dir` hold an `ik-hook` that replays one frozen bin output, byte for byte. */
export const replayBinDir = (dir: string, output: FrozenOutput): string => {
  writeFileSync(join(dir, 'stdout'), output.stdout)
  writeFileSync(join(dir, 'stderr'), output.stderr)

  writeFileSync(
    join(dir, 'ik-hook'),
    `#!/bin/sh\ncat >/dev/null\ncat '${dir}/stdout'\ncat '${dir}/stderr' >&2\nexit ${output.status}\n`,
  )

  chmodSync(join(dir, 'ik-hook'), 0o755)

  return dir
}

/** Runs one launcher file for one closed lane, as the `sh` guard would, with `ik-hook` resolved from `path`. */
export const runLauncherFile = (
  launcherPath: string,
  lane: string,
  options: { input: string; env: NodeJS.ProcessEnv; cwd?: string },
): Promise<RunResult> => {
  return spawnAsync(process.execPath, [launcherPath, lane], options)
}

/** The differences between what a launcher printed and the frozen harness output, as readable lines. */
export const diffOutput = (label: string, want: FrozenOutput, got: RunResult): string[] => {
  return (['status', 'stdout', 'stderr'] as const)
    .filter((field) => {
      return want[field] !== got[field]
    })
    .map((field) => {
      return `${label}: ${field} ${JSON.stringify(got[field])} != frozen ${JSON.stringify(want[field])}`
    })
}
