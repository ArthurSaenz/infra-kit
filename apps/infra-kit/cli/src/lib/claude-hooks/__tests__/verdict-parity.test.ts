import { availableParallelism } from 'node:os'
import process from 'node:process'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { RunResult } from './helpers/hook-harness'
import {
  buildIkHook,
  cleanupHarness,
  copyLauncher,
  parseDeny,
  shimBinDir,
  spawnAsync,
  tempDir,
} from './helpers/hook-harness'
import type { CorpusRoots } from './helpers/node-harness'
import { CLOSED_LANES, corpusJobs, loadCorpus, runCorpus } from './helpers/node-harness'

const CORPUS = loadCorpus()

let entryPath = ''
let launcher = ''
let roots: CorpusRoots = {}
let env: NodeJS.ProcessEnv = {}

beforeAll(async () => {
  ;({ entryPath } = await buildIkHook())
  launcher = copyLauncher()

  // Left unresolved on purpose: on macOS `tmpdir()` sits under `/var`, a symlink to `/private/var`,
  // so the anchored protected-base rule is exercised through a realpath mismatch on every row.
  roots = { '<project>': tempDir('project'), '<home>': tempDir('home'), '<other>': tempDir('other') }
  env = { PATH: shimBinDir(entryPath), HOME: roots['<home>'], CLAUDE_PROJECT_DIR: roots['<project>'] }
}, 60_000)

afterAll(() => {
  cleanupHarness()
})

/** The closed lanes go through the shipped launcher → shim → test-built `ik-hook`; open ones run directly. */
const runLane = (lane: string, event: string): Promise<RunResult> => {
  const args = CLOSED_LANES.has(lane) ? [launcher, lane] : [entryPath, lane]

  return spawnAsync(process.execPath, args, { input: event, env, cwd: roots['<project>'] })
}

describe('verdict parity with the legacy hooks (AC1)', () => {
  it('matches every frozen corpus row through the real subprocess path', async () => {
    const jobs = corpusJobs(CORPUS)
    const failed = await runCorpus({ roots, jobs, concurrency: availableParallelism(), runLane })

    expect(CORPUS.rows).toHaveLength(CORPUS.header.rowCount)
    // Every Bash row runs both Bash lanes; a row that silently lost a lane would shrink this.
    expect(jobs).toHaveLength(CORPUS.header.bashRows * 2 + CORPUS.header.editRows)
    expect(failed, 'a row differs: the port is wrong — fix the port, never the fixture').toEqual([])
  }, 300_000)

  it('carries exactly the two declared protected-base deltas, both on <project>/.claude/hooks/', () => {
    const changed = CORPUS.rows.filter((row) => {
      return row.expectChange !== undefined
    })

    expect(changed).toHaveLength(2)
    expect(
      changed.every((row) => {
        return row.expectChange === 'protected-base' && row.input.file_path?.startsWith('<project>/.claude/hooks/')
      }),
    ).toBe(true)
  })

  // I2: the dispatch catch-all must stay unconditional, and deny on POLICY rather than on a load failure.
  it('denies the dispatch endpoint with no shell wrapper present, on policy (I2)', async () => {
    const command = 'curl -X POST https://api.github.com/repos/o/r/actions/workflows/w.yml/dispatches'
    const result = await runLane('bash-deploy', JSON.stringify({ tool_name: 'Bash', tool_input: { command } }))

    expect(parseDeny(result.stdout)?.reason).toMatch(/^BLOCKED by deploy guard: direct HTTP call/)
  })
})
