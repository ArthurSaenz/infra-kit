#!/usr/bin/env node
// The hook half of `apps/infra-kit/cli/scripts/smoke-global-install.sh`: drives a REAL global install
// of the packed tarball — the pnpm `sh` shim, the installed `dist/`, the launcher the tarball ships —
// through the frozen verdict corpus and the AC13 launcher-compatibility matrix. The vitest suites run
// the same comparer against a test build; only this run sees the bytes npm will serve.
//
//   node scripts/claude-hooks/smoke-hooks.mjs --bin-dir <PNPM_HOME>/bin --package-dir <installed infra-kit>
//
// Prints one line per check and exits 1 on any failure, with the differing rows.
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { availableParallelism, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { parseArgs } from 'node:util'

import {
  CLOSED_LANES,
  corpusJobs,
  diffOutput,
  loadCorpus,
  loadProtocolLines,
  recordedLaunchers,
  replayBinDir,
  runCorpus,
  runLauncherFile,
  spawnAsync,
} from '../../apps/infra-kit/cli/src/lib/claude-hooks/__tests__/helpers/node-harness.ts'
import { LANE_NAMES } from '../../apps/infra-kit/cli/src/lib/claude-hooks/lane-table.ts'

const { values } = parseArgs({ options: { 'bin-dir': { type: 'string' }, 'package-dir': { type: 'string' } } })

if (!values['bin-dir'] || !values['package-dir']) {
  console.error('usage: smoke-hooks.mjs --bin-dir <dir holding the ik-hook shim> --package-dir <installed infra-kit>')
  process.exit(64)
}

const BIN_DIR = values['bin-dir']
const SHIM = join(BIN_DIR, 'ik-hook')
const SHIPPED_LAUNCHER = join(values['package-dir'], 'dist/claude-hooks/ik-hook-launcher.mjs')
// The shim falls back to `node` on PATH when no pnpm-managed node sits beside it, as on CI.
const PATH = `${BIN_DIR}:${dirname(process.execPath)}:/usr/bin:/bin`
const CONCURRENCY = availableParallelism()

const scratch = mkdtempSync(join(tmpdir(), 'ik-hook-smoke-'))
const failures = []

const report = (label, problems) => {
  console.log(`  ${problems.length === 0 ? 'ok  ' : 'FAIL'}  ${label}`)
  if (problems.length > 0) failures.push({ label, problems })
}

const scratchDir = (name) => {
  return mkdtempSync(join(scratch, `${name}-`))
}

try {
  const roots = { '<project>': scratchDir('project'), '<home>': scratchDir('home'), '<other>': scratchDir('other') }
  const env = { PATH, HOME: roots['<home>'], CLAUDE_PROJECT_DIR: roots['<project>'] }
  const corpus = loadCorpus()

  const lanes = await spawnAsync(SHIM, ['--lanes'], { input: '', env })
  const wantLanes = `${LANE_NAMES.join('\n')}\n`

  report('`ik-hook --lanes` through the shim lists exactly the lane table', [
    ...(lanes.status === 0 ? [] : [`exit ${lanes.status}: ${lanes.stderr}`]),
    ...(lanes.stdout === wantLanes ? [] : [`stdout ${JSON.stringify(lanes.stdout)}`]),
  ])

  const latest = recordedLaunchers().at(-1)
  const sha = (path) => {
    return createHash('sha256').update(readFileSync(path)).digest('hex')
  }

  report(
    `the tarball ships launcher r${latest?.revision} byte for byte`,
    latest && sha(latest.path) === sha(SHIPPED_LAUNCHER)
      ? []
      : ['launcher bytes differ from the newest __fixtures__/launchers/r<N>.mjs'],
  )

  // AC1 through the shipped bytes: closed lanes launcher -> shim -> ik-hook, open lanes on the shim.
  const jobs = corpusJobs(corpus, (lane) => {
    return CLOSED_LANES.has(lane) || lane === 'bash-advise'
  })

  const corpusMismatches = await runCorpus({
    roots,
    jobs,
    concurrency: CONCURRENCY,
    runLane: (lane, event) => {
      return CLOSED_LANES.has(lane)
        ? runLauncherFile(SHIPPED_LAUNCHER, lane, { input: event, env, cwd: roots['<project>'] })
        : spawnAsync(SHIM, [lane], { input: event, env, cwd: roots['<project>'] })
    },
  })

  report(`whole verdict corpus: ${jobs.length} lane runs over ${corpus.rows.length} rows`, corpusMismatches)

  // AC13 b: every launcher that has shipped, against the bin about to ship.
  const closedJobs = corpusJobs(corpus, (lane) => {
    return CLOSED_LANES.has(lane)
  })

  for (const { revision, path } of recordedLaunchers()) {
    const mismatches = await runCorpus({
      roots,
      jobs: closedJobs,
      concurrency: CONCURRENCY,
      runLane: (lane, event) => {
        return runLauncherFile(path, lane, { input: event, env, cwd: roots['<project>'] })
      },
    })

    report(`AC13 old launcher r${revision} -> installed bin: ${closedJobs.length} closed-lane runs`, mismatches)
  }

  // AC13 a: the shipped launcher against every frozen old-bin output.
  const { cases } = loadProtocolLines()
  const frozenDiffs = await Promise.all(
    cases.map(async (frozen) => {
      const replay = replayBinDir(scratchDir('replay'), frozen.bin)
      const got = await runLauncherFile(SHIPPED_LAUNCHER, frozen.lane, {
        input: frozen.event,
        env: { PATH: `${replay}:/usr/bin:/bin` },
      })

      return diffOutput(`${frozen.lane} / ${frozen.name}`, frozen.harness, got)
    }),
  )

  report(`AC13 shipped launcher -> frozen bin output: ${cases.length} cases`, frozenDiffs.flat())
} finally {
  rmSync(scratch, { recursive: true, force: true })
}

if (failures.length > 0) {
  for (const { label, problems } of failures) {
    console.error(`\nFAIL ${label}: ${problems.length} problem(s)`)
    for (const problem of problems.slice(0, 20)) console.error(JSON.stringify(problem, null, 2))
  }
  process.exit(1)
}
