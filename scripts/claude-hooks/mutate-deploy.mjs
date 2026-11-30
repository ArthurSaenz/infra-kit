#!/usr/bin/env node
// `pnpm run mutate:deploy` (from apps/infra-kit/cli): proves every guarded literal of the deploy lane
// is EXERCISED, not just named. `bash-deploy-coverage.test.ts` only pins that a test mentions each
// literal; a row can mention one and still pass with it deleted (the wrapper scan denies anyway).
//
// For every member of the exported literal sets and every dispatch head, this script deletes it in a
// temp copy of `lanes/bash-deploy.ts`, then runs `bash-deploy.test.ts` and the deploy rows of the frozen
// parity corpus against that copy. A mutant either fails one of them (killed) or survives; a survivor
// passes only when `lanes/__tests__/__fixtures__/deploy-mutation-survivors.json` records it with a
// reason. The working tree is never written.
//
// Two traps the one-off version of this measurement hit (README "The deploy lane is tested by
// mutation"), both guarded here:
// - A mutant that does not parse or load fails every test and would read as "killed". Each mutant is
//   imported first, and must load with exactly its literal gone; otherwise the run aborts.
// - A broken harness kills every mutant. The unmutated copy goes through the same path first and must
//   pass both instruments.
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { availableParallelism, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'

import {
  compareRun,
  corpusEvent,
  corpusJobs,
  loadCorpus,
  mapLimit,
} from '../../apps/infra-kit/cli/src/lib/claude-hooks/__tests__/helpers/node-harness.ts'
import { parseEvent } from '../../apps/infra-kit/cli/src/lib/claude-hooks/event.ts'
import { renderClosed } from '../../apps/infra-kit/cli/src/lib/claude-hooks/verdict.ts'

const CLI_ROOT = resolve(import.meta.dirname, '../../apps/infra-kit/cli')
const LANE_SOURCE = join(CLI_ROOT, 'src/lib/claude-hooks/lanes/bash-deploy.ts')
const SURVIVORS_PATH = join(
  CLI_ROOT,
  'src/lib/claude-hooks/lanes/__tests__/__fixtures__/deploy-mutation-survivors.json',
)
const SUITE_RUNNER = join(import.meta.dirname, 'mutate-deploy-suite.mjs')

// The literal sets the lane exports. GH_HEAD is the one dispatch head held as a lone constant.
const SETS = ['SHELL_WRAPPERS', 'PREFIX_COMMANDS', 'BARE_PREFIX_FAILS_CLOSED', 'GUARDED_TOOLS', 'INFRA_KIT_HEADS']
const GH_HEAD_DECLARATION = "export const GH_HEAD = 'gh'"

const started = Date.now()
const source = readFileSync(LANE_SOURCE, 'utf8')
const original = await import(pathToFileURL(LANE_SOURCE).href)
const scratch = mkdtempSync(join(tmpdir(), 'ik-mutate-deploy-'))

const escape = (text) => {
  return text.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`)
}

/** The source span of `export const NAME … ])`, so a literal is deleted only inside its own set. */
const declarationSpan = (name) => {
  const start = source.indexOf(`export const ${name}`)
  const end = start === -1 ? -1 : source.indexOf('])', start)

  if (end === -1) throw new Error(`bash-deploy.ts: no \`export const ${name} … ])\` declaration`)

  return { start, end }
}

const mutants = [
  ...SETS.flatMap((set) => {
    const { start, end } = declarationSpan(set)
    const span = source.slice(start, end)

    return [...original[set]].map((literal) => {
      const pattern = new RegExp(String.raw`'${escape(literal)}'\s*,?\s*`, 'g')

      if ((span.match(pattern) ?? []).length !== 1) {
        throw new Error(`${set}: '${literal}' is not spelled exactly once in its declaration`)
      }

      return { set, literal, text: source.slice(0, start) + span.replace(pattern, '') + source.slice(end) }
    })
  }),
  { set: 'GH_HEAD', literal: 'gh', text: source.replace(GH_HEAD_DECLARATION, "export const GH_HEAD = ''") },
]

if (!source.includes(GH_HEAD_DECLARATION)) throw new Error(`bash-deploy.ts: no \`${GH_HEAD_DECLARATION}\``)

/** Writes a copy of the lane with `text` and imports it. A copy that does not load throws: never "killed". */
const loadCopy = async (name, text) => {
  const dir = join(scratch, name)

  mkdirSync(dir)
  writeFileSync(join(dir, 'bash-deploy.ts'), text)

  return { path: join(dir, 'bash-deploy.ts'), module: await import(pathToFileURL(join(dir, 'bash-deploy.ts')).href) }
}

/** Loads one mutant; throws unless exactly its literal is gone. */
const loadMutant = async (index, mutant) => {
  const copy = await loadCopy(`mutant-${index}`, mutant.text)

  const exact =
    mutant.set === 'GH_HEAD'
      ? copy.module.GH_HEAD === ''
      : !copy.module[mutant.set].has(mutant.literal) && copy.module[mutant.set].size === original[mutant.set].size - 1

  if (!exact)
    throw new Error(`mutant ${mutant.set}:${mutant.literal} loaded, but not with exactly that literal deleted`)

  return copy
}

const CORPUS = loadCorpus()
const DEPLOY_JOBS = corpusJobs(CORPUS, (lane) => {
  return lane === 'bash-deploy'
})
const ROOTS = { '<project>': '/ik-mutate/project', '<home>': '/ik-mutate/home', '<other>': '/ik-mutate/other' }

/**
 * What the harness gets for one row: the lane's verdict, rendered as the protocol line and translated
 * the way the launcher translates it (launcher-compat.test.ts pins that translation).
 */
const harnessOutput = async (module, event) => {
  const verdict = await module.run(parseEvent(event), { lane: 'bash-deploy', projectDir: ROOTS['<project>'] })
  const { decision, reason } = JSON.parse(renderClosed('bash-deploy', verdict).stdout)
  const stdout =
    decision === 'deny'
      ? JSON.stringify({
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: reason,
          },
        })
      : ''

  return { status: 0, signal: null, stdout, stderr: '' }
}

const corpusMismatches = async (module) => {
  const results = await Promise.all(
    DEPLOY_JOBS.map(async (job) => {
      return compareRun(ROOTS, job, await harnessOutput(module, corpusEvent(ROOTS, job.row)))
    }),
  )

  return results.filter(Boolean).length
}

const runSuite = (lanePath) => {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [SUITE_RUNNER, lanePath], {
      cwd: CLI_ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let output = ''

    child.stdout.on('data', (chunk) => {
      output += chunk
    })
    child.stderr.on('data', (chunk) => {
      output += chunk
    })
    child.on('close', (status) => {
      resolvePromise({ passed: status === 0, output })
    })
  })
}

try {
  const baseline = await loadCopy('baseline', source)
  const baselineCorpus = await corpusMismatches(baseline.module)
  const baselineSuite = await runSuite(baseline.path)

  if (baselineCorpus !== 0 || !baselineSuite.passed) {
    console.error(baselineSuite.output)
    throw new Error(
      `the UNMUTATED copy fails (corpus mismatches ${baselineCorpus}, suite ${baselineSuite.passed ? 'pass' : 'fail'}) — the harness is broken, not the lane`,
    )
  }

  const results = await mapLimit(
    mutants.map((mutant, index) => {
      return { mutant, index }
    }),
    Math.max(1, Math.floor(availableParallelism() / 2)),
    async ({ mutant, index }) => {
      const { path, module } = await loadMutant(index, mutant)
      const [corpusKills, suite] = await Promise.all([corpusMismatches(module), runSuite(path)])

      return { ...mutant, corpusKills, suiteKilled: !suite.passed }
    },
  )

  const recorded = JSON.parse(readFileSync(SURVIVORS_PATH, 'utf8')).survivors
  const key = (entry) => {
    return `${entry.set}:${entry.literal}`
  }
  const survivors = results.filter((result) => {
    return result.corpusKills === 0 && !result.suiteKilled
  })
  const unexplained = survivors.filter((survivor) => {
    return !recorded.some((entry) => {
      return key(entry) === key(survivor) && typeof entry.reason === 'string' && entry.reason.length > 0
    })
  })
  const stale = recorded.filter((entry) => {
    return !survivors.some((survivor) => {
      return key(survivor) === key(entry)
    })
  })

  for (const result of results) {
    const by = [
      result.suiteKilled ? 'suite' : null,
      result.corpusKills > 0 ? `corpus (${result.corpusKills} rows)` : null,
    ]
      .filter(Boolean)
      .join(' + ')

    console.log(`  ${by ? 'killed  ' : 'SURVIVED'}  ${key(result).padEnd(34)} ${by}`)
  }

  const seconds = ((Date.now() - started) / 1000).toFixed(1)

  console.log(
    `\nmutate:deploy: ${results.length} mutants, ${results.length - survivors.length} killed, ${survivors.length} survived (${survivors.length - unexplained.length} recorded), ${seconds}s`,
  )

  if (unexplained.length > 0 || stale.length > 0) {
    for (const survivor of unexplained) {
      console.error(
        `unrecorded survivor ${key(survivor)}: add a bash-deploy.test.ts row that exercises it WITHOUT a shell wrapper`,
      )
    }
    for (const entry of stale)
      console.error(`stale survivor record ${key(entry)}: it is killed now — delete the record`)
    process.exitCode = 1
  }
} finally {
  rmSync(scratch, { recursive: true, force: true })
}
