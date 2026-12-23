// Each test gets its own mkdtemp log dir and injects `env`, so the file is safe under vitest's
// parallel file runner and never touches the developer's real ~/.cache/claude-hooks.
import * as esbuild from 'esbuild'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import { appendWaitRecord, envInt, waitLogDir } from '../wait-log'

const CLI_VERSION = '9.9.9-test'
const REPO_ROOT = join(import.meta.dirname, '..', '..', '..', '..', '..', '..', '..')

let dir = ''
let bundleDir = ''
let bundledWaitLog = ''

beforeAll(async () => {
  // A child process cannot import the .ts source, so it imports the same module bundled.
  bundleDir = mkdtempSync(join(tmpdir(), 'ik-waitlog-bundle-'))
  bundledWaitLog = join(bundleDir, 'wait-log.mjs')

  await esbuild.build({
    entryPoints: [join(import.meta.dirname, '..', 'wait-log.ts')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    outfile: bundledWaitLog,
  })
}, 60_000)

afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true })
  dir = ''
})

afterAll(() => {
  rmSync(bundleDir, { recursive: true, force: true })
})

const makeLogDir = (): string => {
  dir = mkdtempSync(join(tmpdir(), 'ik-waits-'))

  return dir
}

const append = (record: Record<string, unknown>): string | null => {
  return appendWaitRecord(record, { cliVersion: CLI_VERSION, env: { CLAUDE_HOOK_LOG_DIR: dir } })
}

const readLog = (logDir: string): Record<string, unknown>[] => {
  return readFileSync(join(logDir, 'waits.jsonl'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      return JSON.parse(line) as Record<string, unknown>
    })
}

describe('appendWaitRecord', () => {
  it('the wait log appends one JSON line per record, stamped with ts', () => {
    makeLogDir()
    expect(append({ event: 'start', id: 'a' })).toBeNull()
    expect(append({ event: 'end', id: 'a', outcome: 'ran' })).toBeNull()

    const records = readLog(dir)

    expect(
      records.map(({ event }) => {
        return event
      }),
    ).toEqual(['start', 'end'])

    expect(
      records.every(({ ts }) => {
        return Number.isInteger(ts)
      }),
    ).toBe(true)
  })

  // The legacy `.mjs` gate writes neither field, so these two are how one mixed log tells the
  // writers apart. Written LAST, so a record carrying its own `impl` cannot pose as the other writer.
  it('every record gains impl "cli" and the caller-supplied cliVersion, which a record cannot override', () => {
    makeLogDir()
    append({ event: 'start', id: 'b', impl: 'mjs', cliVersion: 'spoofed' })

    const [record] = readLog(dir)

    expect(record).toMatchObject({ event: 'start', id: 'b', impl: 'cli', cliVersion: CLI_VERSION })
    expect(Object.keys(record ?? {})[0], 'ts stays the first key, as the legacy writer emits it').toBe('ts')
  })

  // Gates append without holding any lock. O_APPEND keeps each line whole; a read-modify-write would
  // drop or tear lines under exactly this load.
  it('concurrent appenders lose no line', async () => {
    makeLogDir()
    const writer = `
      import { appendWaitRecord } from ${JSON.stringify(bundledWaitLog)};
      const env = { CLAUDE_HOOK_LOG_DIR: ${JSON.stringify(dir)} };
      Array.from({ length: 200 }, (_, n) =>
        appendWaitRecord({ event: 'probe', writer: process.argv[1], n }, { cliVersion: 'x', env }));
    `

    await Promise.all(
      ['0', '1', '2', '3'].map(async (writerId) => {
        return new Promise<void>((resolvePromise, reject) => {
          const child = spawn(process.execPath, ['--input-type=module', '-e', writer, writerId])

          child.on('exit', (code) => {
            if (code === 0) resolvePromise()
            else reject(new Error(`writer exited ${code}`))
          })
        })
      }),
    )

    const records = readLog(dir)

    expect(records).toHaveLength(800)
    for (const writerId of ['0', '1', '2', '3']) {
      const lines = records.filter(({ writer }) => {
        return writer === writerId
      })

      expect(lines, `writer ${writerId}`).toHaveLength(200)
    }
  })

  it('an oversized log is rotated by rename and only the newest 4 rotations are kept', () => {
    makeLogDir()
    for (const at of [1, 2, 3, 4, 5]) writeFileSync(join(dir, `waits.${at}.1.jsonl`), '{}\n')
    writeFileSync(join(dir, 'waits.jsonl'), `${'x'.repeat(256 * 1024)}\n`)

    append({ event: 'start', id: 'after-rotation' })

    expect(
      readLog(dir).map(({ id }) => {
        return id
      }),
      'the live file starts fresh',
    ).toEqual(['after-rotation'])

    const rotated = readdirSync(dir).filter((name) => {
      return /^waits\.\d+\.\d+\.jsonl$/.test(name)
    })

    expect(rotated).toHaveLength(4)
    expect(rotated, 'oldest dropped').not.toContain('waits.1.1.jsonl')
    expect(rotated, 'oldest dropped').not.toContain('waits.2.1.jsonl')
  })

  it('a log at exactly 256 KB is not rotated — only a larger one is', () => {
    makeLogDir()
    writeFileSync(join(dir, 'waits.jsonl'), `${'x'.repeat(256 * 1024 - 1)}\n`)

    append({ event: 'start', id: 'kept' })

    expect(readdirSync(dir)).toEqual(['waits.jsonl'])
  })

  it('an unwritable log dir is reported, never thrown', () => {
    makeLogDir()
    const blocker = join(dir, 'not-a-dir')

    writeFileSync(blocker, 'not a directory')

    let reported: string | null = null

    expect(() => {
      reported = appendWaitRecord(
        { event: 'start', id: 'x' },
        { cliVersion: CLI_VERSION, env: { CLAUDE_HOOK_LOG_DIR: join(blocker, 'nested') } },
      )
    }).not.toThrow()

    expect(reported).toBe('claude-hooks: wait log not written (ENOTDIR)\n')
  })
})

describe('seams', () => {
  it('cLAUDE_HOOK_LOG_DIR overrides the per-user default, which is ~/.cache/claude-hooks', () => {
    expect(waitLogDir({ CLAUDE_HOOK_LOG_DIR: '/x/y' })).toBe('/x/y')
    expect(waitLogDir({})).toMatch(/\/\.cache\/claude-hooks$/)
    expect(waitLogDir({ CLAUDE_HOOK_LOG_DIR: '' }), 'empty is unset').toMatch(/\/\.cache\/claude-hooks$/)
  })

  it('envInt falls back on unset, empty or non-numeric values', () => {
    expect(envInt('N', 7, {})).toBe(7)
    expect(envInt('N', 7, { N: '' })).toBe(7)
    expect(envInt('N', 7, { N: 'abc' })).toBe(7)
    expect(envInt('N', 7, { N: '42' })).toBe(42)
    expect(envInt('N', 7, { N: '-3' })).toBe(-3)
  })
})

// --------------------------------------------------------------------------------- README query

// Verbatim from the README block under `<!-- wait-log-query -->`; the test below pins the two equal.
const WAIT_LOG_QUERY = `cat ~/.cache/claude-hooks/waits*.jsonl | jq -s '
  group_by(.id)
  | map({repo: (map(select(.event == "start"))[0].repo // "?"),
         outcome: (map(select(.event == "end"))[0].outcome // "killed")})
  | group_by(.repo)
  | map({repo: .[0].repo, total: length,
         outcomes: (group_by(.outcome) | map({key: .[0].outcome, value: length}) | from_entries)})'`

// This module's README first; the legacy one only while a checkout predates it.
const README_CANDIDATES = [
  join(import.meta.dirname, '..', 'README.md'),
  join(REPO_ROOT, '.claude', 'hooks', 'README.md'),
]

interface QueryRow {
  repo: string
  total: number
  outcomes: Record<string, number>
}

const hasJq = spawnSync('/bin/sh', ['-c', 'command -v jq']).status === 0

const groupBy = <T>(items: T[], key: (item: T) => string): T[][] => {
  const groups = new Map<string, T[]>()

  for (const item of items) groups.set(key(item), [...(groups.get(key(item)) ?? []), item])

  return [...groups.keys()].sort().map((name) => {
    return groups.get(name) ?? []
  })
}

// The jq program re-stated, for a machine without jq. It cannot replace the real run where jq exists.
const queryInProcess = (logDir: string): QueryRow[] => {
  const records = readdirSync(logDir)
    .filter((name) => {
      return /^waits.*\.jsonl$/.test(name)
    })
    .flatMap((name) => {
      return readFileSync(join(logDir, name), 'utf8').split('\n').filter(Boolean)
    })
    .map((line) => {
      return JSON.parse(line) as Record<string, unknown>
    })

  const runs = groupBy(records, (record) => {
    return String(record.id)
  }).map((run) => {
    const start = run.find(({ event }) => {
      return event === 'start'
    })

    const end = run.find(({ event }) => {
      return event === 'end'
    })

    return { repo: String(start?.repo ?? '?'), outcome: String(end?.outcome ?? 'killed') }
  })

  return groupBy(runs, ({ repo }) => {
    return repo
  }).map((group) => {
    const outcomes = groupBy(group, ({ outcome }) => {
      return outcome
    }).map((same) => {
      return [same[0]?.outcome ?? '', same.length] as const
    })

    return { repo: group[0]?.repo ?? '', total: group.length, outcomes: Object.fromEntries(outcomes) }
  })
}

const runQuery = (logDir: string): QueryRow[] => {
  if (!hasJq) return queryInProcess(logDir)

  const command = WAIT_LOG_QUERY.replace('~/.cache/claude-hooks', `'${logDir}'`)
  const result = spawnSync('/bin/sh', ['-c', command], { encoding: 'utf8' })

  expect(result.status, result.stderr).toBe(0)

  return JSON.parse(result.stdout) as QueryRow[]
}

const shapeOf = (rows: QueryRow[]): string[][] => {
  return rows.map((row) => {
    return [
      ...Object.keys(row).sort(),
      typeof row.repo,
      typeof row.total,
      typeof row.outcomes,
      String(
        Object.values(row.outcomes).every((value) => {
          return Number.isInteger(value)
        }),
      ),
    ]
  })
}

// What the legacy `.mjs` gate wrote: no `impl`, no `cliVersion`.
const LEGACY_LINES = [
  { ts: 1, event: 'start', id: 'old-1', repo: 'infra-kit', waitedMs: 12, lock: true },
  { ts: 2, event: 'end', id: 'old-1', outcome: 'ran' },
  { ts: 3, event: 'start', id: 'old-2', repo: 'starter', waitedMs: 0, lock: true },
]
  .map((line) => {
    return JSON.stringify(line)
  })
  .join('\n')

describe('the README wait-log query', () => {
  it('the query in this test is the one the README documents', () => {
    const readme = README_CANDIDATES.find((path) => {
      return existsSync(path)
    })

    expect(readme, 'a wait-log README must exist').toBeTruthy()

    const body = readFileSync(readme ?? '', 'utf8')
    // `\n+`: prettier puts a blank line between the marker comment and the fence.
    const block = /<!-- wait-log-query -->\n+```sh\n([\s\S]*?)\n```/.exec(body)?.[1]

    expect(block).toBe(WAIT_LOG_QUERY)
  })

  it('gives the same output shape on an old-only log and on a mixed old/new log', () => {
    makeLogDir()
    const oldOnly = join(dir, 'old-only')
    const mixed = join(dir, 'mixed')

    mkdirSync(oldOnly)
    mkdirSync(mixed)

    writeFileSync(join(oldOnly, 'waits.jsonl'), `${LEGACY_LINES}\n`)
    // A rotated legacy file plus a live file the CLI appends to: the `waits*` glob reads both.
    writeFileSync(join(mixed, 'waits.1.1.jsonl'), `${LEGACY_LINES}\n`)
    const env = { CLAUDE_HOOK_LOG_DIR: mixed }

    appendWaitRecord(
      { event: 'start', id: 'new-1', repo: 'infra-kit', waitedMs: 5, lock: true },
      { cliVersion: CLI_VERSION, env },
    )

    appendWaitRecord({ event: 'end', id: 'new-1', outcome: 'blocked' }, { cliVersion: CLI_VERSION, env })

    appendWaitRecord(
      { event: 'start', id: 'new-2', repo: 'hulyo', waitedMs: 0, lock: false },
      { cliVersion: CLI_VERSION, env },
    )

    appendWaitRecord({ event: 'end', id: 'new-2', outcome: 'skipped' }, { cliVersion: CLI_VERSION, env })

    const oldRows = runQuery(oldOnly)
    const mixedRows = runQuery(mixed)

    expect(oldRows).toEqual([
      { repo: 'infra-kit', total: 1, outcomes: { ran: 1 } },
      { repo: 'starter', total: 1, outcomes: { killed: 1 } },
    ])

    expect(mixedRows).toEqual([
      { repo: 'hulyo', total: 1, outcomes: { skipped: 1 } },
      { repo: 'infra-kit', total: 2, outcomes: { blocked: 1, ran: 1 } },
      { repo: 'starter', total: 1, outcomes: { killed: 1 } },
    ])

    expect(new Set(shapeOf(mixedRows).map(String))).toEqual(new Set(shapeOf(oldRows).map(String)))
  })
})
