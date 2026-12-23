// AC4: the launcher allows only on exactly one protocol line, so a closed lane must print exactly
// one, whatever arrives; an open lane talks to the harness directly and must never print one.
import { readFileSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { resolve } from 'node:path'
import process from 'node:process'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { buildIkHook, cleanupHarness, mapLimit, spawnAsync, tempDir } from './helpers/hook-harness'

interface CorpusRow {
  tool: string
  input: Record<string, string>
}

const CORPUS_ROWS = (
  JSON.parse(readFileSync(resolve(import.meta.dirname, '__fixtures__/verdict-corpus.json'), 'utf8')) as {
    rows: CorpusRow[]
  }
).rows

// Malformed and off-matcher events: the shapes a lane is most likely to mishandle.
const EXTRA_EVENTS = [
  '',
  '{bad json',
  'null',
  '[]',
  '5',
  '{}',
  JSON.stringify({ tool_name: '' }),
  JSON.stringify({ tool_name: 'Bash', tool_input: { command: 5 } }),
  JSON.stringify({ tool_name: 'Write', tool_input: { file_path: ['x'] } }),
  JSON.stringify({ tool_name: 'Read', tool_input: {} }),
]

const PROTOCOL_LINE = /^\{"ikHook":1,[^\n]*\}\n$/

let entryPath = ''
let env: NodeJS.ProcessEnv = {}
let events: string[] = []

beforeAll(async () => {
  ;({ entryPath } = await buildIkHook())

  const project = tempDir('shape-project')

  env = { PATH: '/usr/bin:/bin', HOME: tempDir('shape-home'), CLAUDE_PROJECT_DIR: project }

  events = [
    ...CORPUS_ROWS.map((row) => {
      return JSON.stringify({ tool_name: row.tool, tool_input: row.input }).replaceAll('<project>', project)
    }),
    ...EXTRA_EVENTS,
  ]
}, 60_000)

afterAll(() => {
  cleanupHarness()
})

const runAll = (lane: string): Promise<{ event: string; status: number | null; stdout: string }[]> => {
  return mapLimit(events, availableParallelism(), async (event) => {
    const result = await spawnAsync(process.execPath, [entryPath, lane], { input: event, env })

    return { event, status: result.status, stdout: result.stdout }
  })
}

describe('ik-hook output shape (AC4)', () => {
  it.each(['bash-deploy', 'edit-protect'])(
    'closed lane %s exits 0 with exactly one protocol line for every event',
    async (lane) => {
      const bad = (await runAll(lane)).filter((run) => {
        if (run.status !== 0 || !PROTOCOL_LINE.test(run.stdout)) return true

        const line = JSON.parse(run.stdout) as { lane?: unknown }

        return line.lane !== lane
      })

      expect(bad).toEqual([])
    },
    120_000,
  )

  it('open lane bash-advise prints nothing or one harness JSON object, never a protocol line', async () => {
    const bad = (await runAll('bash-advise')).filter((run) => {
      if (run.stdout.includes('ikHook')) return true
      if (run.stdout === '') return false

      try {
        const parsed: unknown = JSON.parse(run.stdout)

        return typeof parsed !== 'object' || parsed === null || Array.isArray(parsed) || run.stdout.includes('\n')
      } catch {
        return true
      }
    })

    expect(bad).toEqual([])
  }, 120_000)
})
