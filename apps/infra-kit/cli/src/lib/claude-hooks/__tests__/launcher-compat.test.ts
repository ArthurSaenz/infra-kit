// AC13: the protocol between the launcher and `ik-hook` is append-only, in both directions. Vendor sync
// delivers a launcher to a repo in one commit, auto-update delivers a bin to each machine within about
// 20 min, so for a while every pairing exists in the fleet.
//
// (a) New launcher → old bin. `protocol-lines.v1.json` freezes what a released bin printed. The current
//     launcher, fed those bytes through a stub `ik-hook`, must still print the frozen harness output.
//     A release whose bin output changes APPENDS `protocol-lines.v<N>.json` (capture-protocol-lines.mjs)
//     and adds it to FROZEN_BINS below; a frozen file is never edited.
// (b) Old launcher → new bin. Every launcher revision that has shipped is a byte copy in
//     `__fixtures__/launchers/r<N>.mjs`, pinned to its RELEASED_REVISIONS hash. Each one must give the
//     current bin the same verdicts as the current launcher. A HOOKS_REVISION bump adds `r<N>.mjs` and
//     its RELEASED_REVISIONS row; the old files stay, because repos keep running them.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { HOOKS_REVISION } from '../hooks-revision'
import { LAUNCHER_SOURCE, buildIkHook, cleanupHarness, shimBinDir, tempDir } from './helpers/hook-harness'
import type { CorpusRoots } from './helpers/node-harness'
import {
  CLOSED_LANES,
  PROTOCOL_CASES,
  PROTOCOL_LINES_PATH,
  corpusJobs,
  diffOutput,
  loadCorpus,
  loadProtocolLines,
  recordedLaunchers,
  replayBinDir,
  runCorpus,
  runLauncherFile,
} from './helpers/node-harness'
import { RELEASED_REVISIONS } from './helpers/released-revisions'

const FROZEN_BINS = [PROTOCOL_LINES_PATH]
const LAUNCHERS = recordedLaunchers()

describe('new launcher → old bin (AC13 a)', () => {
  afterAll(() => {
    cleanupHarness()
  })

  it.each(FROZEN_BINS)('the current launcher reads every frozen bin output in %s', async (file) => {
    const { cases } = loadProtocolLines(file)

    expect(cases.length, 'an empty fixture would pass vacuously').toBeGreaterThan(0)

    const diffs = await Promise.all(
      cases.map(async (frozen) => {
        const path = replayBinDir(tempDir('replay'), frozen.bin)

        const got = await runLauncherFile(LAUNCHER_SOURCE, frozen.lane, {
          input: frozen.event,
          env: { PATH: `${path}:/usr/bin:/bin` },
        })

        return diffOutput(`${frozen.lane} / ${frozen.name}`, frozen.harness, got)
      }),
    )

    expect(diffs.flat()).toEqual([])
  })

  it('freezes every protocol case, so a case added later cannot go uncaptured', () => {
    const frozen = loadProtocolLines().cases.map(({ lane, name, event }) => {
      return { lane, name, event }
    })

    expect(frozen).toEqual(
      PROTOCOL_CASES.map(({ lane, name, event }) => {
        return { lane, name, event }
      }),
    )
  })

  it('covers every decision a closed lane emits: allow and deny on bash-deploy, allow and block on edit-protect', () => {
    const decisions = loadProtocolLines().cases.map(({ lane, bin }) => {
      return `${lane}:${(JSON.parse(bin.stdout) as { decision: string }).decision}`
    })

    expect(new Set(decisions)).toEqual(
      new Set(['bash-deploy:allow', 'bash-deploy:deny', 'edit-protect:allow', 'edit-protect:block']),
    )
  })
})

describe('old launcher → new bin (AC13 b)', () => {
  let roots: CorpusRoots = {}
  let env: NodeJS.ProcessEnv = {}

  beforeAll(async () => {
    const { entryPath } = await buildIkHook()

    roots = { '<project>': tempDir('project'), '<home>': tempDir('home'), '<other>': tempDir('other') }
    env = { PATH: shimBinDir(entryPath), HOME: roots['<home>'], CLAUDE_PROJECT_DIR: roots['<project>'] }
  }, 60_000)

  afterAll(() => {
    cleanupHarness()
  })

  it('keeps one byte copy per released revision, each matching its pinned hash', () => {
    expect(
      LAUNCHERS.map(({ revision }) => {
        return revision
      }),
    ).toEqual(Object.keys(RELEASED_REVISIONS).map(Number))

    for (const { revision, path } of LAUNCHERS) {
      expect(createHash('sha256').update(readFileSync(path)).digest('hex'), `r${revision}.mjs`).toBe(
        RELEASED_REVISIONS[revision]?.launcherSha256,
      )
    }
  })

  it('records the current revision, so the launcher about to ship is in the matrix too', () => {
    expect(LAUNCHERS.at(-1)?.revision).toBe(HOOKS_REVISION)
    expect(readFileSync(LAUNCHERS.at(-1)!.path, 'utf8')).toBe(readFileSync(LAUNCHER_SOURCE, 'utf8'))
  })

  it.each(LAUNCHERS)(
    'launcher r$revision gives the current bin every frozen closed-lane verdict',
    async ({ path }) => {
      const jobs = corpusJobs(loadCorpus(), (lane) => {
        return CLOSED_LANES.has(lane)
      })

      const mismatches = await runCorpus({
        roots,
        jobs,
        concurrency: availableParallelism(),
        runLane: (lane, event) => {
          return runLauncherFile(path, lane, { input: event, env, cwd: roots['<project>'] })
        },
      })

      expect(jobs.length).toBeGreaterThan(300)
      expect(mismatches).toEqual([])
    },
    300_000,
  )
})
