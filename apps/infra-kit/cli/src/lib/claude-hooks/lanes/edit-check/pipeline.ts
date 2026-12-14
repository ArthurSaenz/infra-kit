// prettier -> `eslint --fix` -> prettier -> re-lint -> tsc, then one exit-2 + stderr report. One
// process, because Claude Code runs matching hooks in PARALLEL with no ordering. Prettier runs last
// and owns the final bytes; stage 3b re-derives the line numbers.
import type { Buffer } from 'node:buffer'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

import { acquireLock, holdsLock, releaseLock } from '../../lock'
import type { Verdict } from '../../verdict'
import { extractToolError, formatReport, hasMissingConfig, parseEslintJson, splitTscBlocks } from './lint-report'
import type { EslintSummary, ReportSection } from './lint-report'
import { runStage } from './run-stage'
import type { StageRun } from './run-stage'

type Env = Record<string, string | undefined>

/**
 * staleMs (120s) > harness timeout (90s, lane table) > waitMs + stage budget (8 + 70). See lock.ts.
 * waitMs was missing from that chain at 2000ms — under the measured hold, 2.6s warm / 4.6s cold.
 */
export const EDIT_LOCK = { waitMs: 8000, staleMs: 120_000 } as const

const PRETTIER_FILES = /\.(?:ts|tsx|js|jsx|json|css|scss|mjs|cjs)$/
const ESLINT_FILES = /\.(?:ts|tsx|js|jsx)$/
const TSC_FILES = /\.(?:ts|tsx)$/

const ESLINT_CONFIGS = ['eslint.config.js', 'eslint.config.mjs', 'eslint.config.cjs', 'eslint.config.ts']

/**
 * Nearest directory at or above `filePath` that holds a package.json, so per-package tooling runs
 * where its config lives instead of at the config-less monorepo root. Bounded by `projectDir` when
 * set; `null` if none is found.
 *
 * @example
 * findPackageDir('/repo/apps/web/src/a.ts', '/repo') // => '/repo/apps/web'
 */
export const findPackageDir = (filePath: string, projectDir: string | null): string | null => {
  const boundary = projectDir ? resolve(projectDir) : null
  let dir = dirname(resolve(filePath))

  while (true) {
    if (existsSync(join(dir, 'package.json'))) return dir
    if (dir === boundary) return null
    const parent = dirname(dir)

    if (parent === dir) return null
    dir = parent
  }
}

interface Target {
  abs: string
  pkgDir: string
  wantsPrettier: boolean
  wantsEslint: boolean
  wantsTsc: boolean
}

interface PipelineRun {
  target: Target
  sections: ReportSection[]
  /** Prettier runs under `--log-level silent`, so an unreported timeout is a 20s stall then exit 0. */
  prettierReported: boolean
}

interface LintState {
  report: EslintSummary | null
  failed: boolean
}

const readBytes = (path: string): Buffer | null => {
  try {
    return readFileSync(path)
  } catch {
    return null
  }
}

// Gated on config presence, not on pkgDir: findPackageDir returns the repo root for root-level
// files, where neither config exists, so both stages skip instead of emitting a blank diagnostic.
const lintsHere = (target: Target): boolean => {
  return (
    target.wantsEslint &&
    ESLINT_CONFIGS.some((name) => {
      return existsSync(join(target.pkgDir, name))
    })
  )
}

const typechecksHere = (target: Target): boolean => {
  return target.wantsTsc && existsSync(join(target.pkgDir, 'tsconfig.json'))
}

const runPrettier = (run: PipelineRun): void => {
  try {
    const result = runStage('prettier', ['--log-level', 'silent', '--write', run.target.abs], {
      cwd: run.target.pkgDir,
      timeout: 10_000,
    })

    if (result.timedOut && !run.prettierReported) {
      run.sections.push({ title: 'Prettier:', lines: ['  inconclusive (timed out)'] })
      run.prettierReported = true
    }
  } catch {
    // Per-stage catch, so one throw cannot skip the stages after it.
  }
}

/** Stage 2's outcome. Exported for its unit test: the status-2 split is the subtle part. */
export const classifyFixRun = (result: StageRun): { state: LintState; section?: ReportSection } => {
  if (result.timedOut) {
    return {
      state: { report: null, failed: true },
      section: { title: 'ESLint:', lines: ['  inconclusive (timed out)'] },
    }
  }

  if (result.missing) {
    // The package has a flat config, so a missing binary is a desynced install, not a checkout
    // without eslint. Silence here is the failure nobody would discover.
    return {
      state: { report: null, failed: true },
      section: {
        title: 'ESLint failed to run:',
        lines: ['  eslint binary not found, but this package has an eslint config — try `pnpm install`'],
      },
    }
  }

  // Unlike `missing`: the binary exists but could not be executed.
  if (result.spawnFailed) return { state: { report: null, failed: false } }

  if (result.status === 2) {
    // status 2 + missing config => silent: a package with no flat config is a normal state.
    if (hasMissingConfig(result.stderr)) return { state: { report: null, failed: false } }
    // ESLint's own failure. Reported as a lint finding it would send the agent hunting through
    // source for a toolchain problem.
    const detail = extractToolError(result.stderr)

    if (!detail) return { state: { report: null, failed: false } }

    return {
      state: { report: null, failed: true },
      section: { title: 'ESLint failed to run:', lines: [`  ${detail}`] },
    }
  }

  return { state: { report: parseEslintJson(result.stdout), failed: false } }
}

// `--quiet` matches CI. No `--cache`: one just-changed file always misses, and it would risk
// corrupting CI's `.eslintcache` by concurrent write.
const lintWithFix = (run: PipelineRun): LintState => {
  try {
    const { state, section } = classifyFixRun(
      runStage('eslint', ['--quiet', '--fix', '--format', 'json', run.target.abs], {
        cwd: run.target.pkgDir,
        timeout: 15_000,
      }),
    )

    if (section) run.sections.push(section)

    return state
  } catch {
    return { report: null, failed: true }
  }
}

// Snapshotted, because a reflow moves the line:col stage 2 just reported.
const reformat = (run: PipelineRun): boolean => {
  try {
    const before = readBytes(run.target.abs)

    runPrettier(run)
    const after = readBytes(run.target.abs)

    return Boolean(before && after && !before.equals(after))
  } catch {
    return false
  }
}

const fixableReappearances = (report: EslintSummary, survivedStage2: Set<string | null>): string[] => {
  return [
    ...new Set(
      report.messages
        .filter((message) => {
          return message.fixable && !survivedStage2.has(message.ruleId)
        })
        .map((message) => {
          return message.ruleId
        }),
    ),
  ].filter((rule): rule is string => {
    return rule !== null
  })
}

// A pure observation of the final file, so its coordinates are the ones the agent will see.
const tryRelint = (run: PipelineRun): EslintSummary | null => {
  try {
    const result = runStage('eslint', ['--quiet', '--format', 'json', run.target.abs], {
      cwd: run.target.pkgDir,
      timeout: 15_000,
    })

    if (result.timedOut || result.missing || result.spawnFailed || result.status === 2) return null

    return parseEslintJson(result.stdout)
  } catch {
    return null
  }
}

/** Stage 3b. Returns the final lint state and the rules prettier put back after eslint fixed them. */
const relint = (run: PipelineRun, stage2: LintState): { state: LintState; conflictRules: string[] } => {
  // Rules eslint could not fix, so their reappearance below proves nothing about prettier.
  const survivedStage2 = new Set(
    stage2.report?.messages.map((message) => {
      return message.ruleId
    }) ?? [],
  )

  const refreshed = tryRelint(run)

  // Fixable AND absent from stage 2 => eslint fixed it, prettier put it back.
  // Why this stays despite never having fired — see the README design notes (`Stage 3b`).
  if (refreshed)
    return {
      state: { report: refreshed, failed: false },
      conflictRules: fixableReappearances(refreshed, survivedStage2),
    }

  // The reflow killed stage 2's line:col, so no fresh report means DISCARD — never print findings at
  // positions that no longer resolve. Catches all three failures: timeout, status 2, throw. The rules
  // were real, only their coordinates died, so they are still named.
  const rules = [...survivedStage2]
    .filter((rule): rule is string => {
      return Boolean(rule)
    })
    .sort()

  run.sections.push({
    title: 'ESLint:',
    lines:
      rules.length > 0
        ? [
            '  inconclusive — the re-lint after reformatting did not complete, so line numbers were dropped.',
            `  Rules reported before reformatting: ${rules.join(', ')}`,
          ]
        : ['  inconclusive — the file was reformatted and could not be re-checked.'],
  })

  return { state: { report: null, failed: true }, conflictRules: [] }
}

const pushLintFindings = (run: PipelineRun, report: EslintSummary | null, conflictRules: string[]): void => {
  if (!report?.errors) return

  const lines = report.messages.map((message) => {
    const rule = message.ruleId ? `  ${message.ruleId}` : ''

    return `  ${message.line}:${message.column}  error  ${message.message}${rule}`
  })

  if (conflictRules.length > 0) {
    lines.push(
      `  prettier/eslint conflict — not agent-fixable (prettier reverts eslint's fix for ${conflictRules.join(', ')}).`,
      '  Fix the config, not the file.',
    )
  }

  run.sections.push({ title: `ESLint (${report.errors} error${report.errors === 1 ? '' : 's'}):`, lines })
}

const tscSection = (result: StageRun): ReportSection | null => {
  if (result.timedOut) return { title: 'TypeScript:', lines: ['  inconclusive (timed out)'] }

  if (result.missing) {
    return {
      title: 'TypeScript failed to run:',
      lines: ['  tsc binary not found, but this package has a tsconfig — try `pnpm install`'],
    }
  }

  if (result.spawnFailed || result.status === 0) return null

  // Joined with a newline: bare concatenation fuses stdout's last line to stderr's first and both
  // stop matching.
  const blocks = splitTscBlocks(`${result.stdout}\n${result.stderr}`)

  if (blocks.length > 0) {
    // Including diagnostics outside the edited file — tsc checks the whole program, and an edit to A
    // can break B.
    return {
      title: 'TypeScript:',
      // Uniform 2-space indent, so tsc's own nesting depth survives.
      lines: blocks.map((block) => {
        return `  ${block.replaceAll('\n', '\n  ')}`
      }),
      maxChars: 2000, // sub-cap, so a type-error flood cannot crowd out the lint findings
    }
  }

  // Non-zero with nothing parseable is tsc failing to RUN, not the code failing to check.
  const detail = extractToolError(`${result.stderr}\n${result.stdout}`)

  return detail ? { title: 'TypeScript failed to run:', lines: [`  ${detail}`] } : null
}

// Runs even after a lint failure: one report covering both beats two round trips.
const typecheck = (run: PipelineRun): void => {
  try {
    // Distinct from the `tsconfig.tsbuildinfo` CI writes at the package root.
    const tsBuildInfo = join(run.target.pkgDir, 'node_modules', '.cache', 'hook-tsc.tsbuildinfo')

    mkdirSync(dirname(tsBuildInfo), { recursive: true })

    const section = tscSection(
      runStage(
        'tsc',
        // `--pretty false` explicitly: `"pretty": true` in a tsconfig forces ANSI colour and a
        // multi-line layout neither diagnostic regex can match.
        ['--noEmit', '--incremental', '--tsBuildInfoFile', tsBuildInfo, '--pretty', 'false'],
        { cwd: run.target.pkgDir, timeout: 20_000 },
      ),
    )

    if (section) run.sections.push(section)
  } catch {
    // Per-stage catch, as in runPrettier.
  }
}

const runStages = (run: PipelineRun): void => {
  const { target } = run

  if (target.wantsPrettier) runPrettier(run)

  const lints = lintsHere(target)
  let lint: LintState = lints ? lintWithFix(run) : { report: null, failed: false }
  const reflowed = target.wantsPrettier && reformat(run)
  let conflictRules: string[] = []

  if (reflowed && lints && !lint.failed) ({ state: lint, conflictRules } = relint(run, lint))

  pushLintFindings(run, lint.report, conflictRules)

  if (typechecksHere(target)) typecheck(run)
}

// The skip must reach the MODEL — silence reads as clean. Not exit 2 (the ping-pong incident) and
// not stderr (dropped on exit 0; measured). See the README design note "A skipped check has to be
// audible".
const skipped = (abs: string, reason: string): Verdict => {
  return {
    kind: 'context',
    hookEventName: 'PostToolUse',
    text: `Checks after editing ${abs}: SKIPPED — ${reason}. Nothing was verified — treat this file as unchecked, and re-check with: pnpm run qa`,
  }
}

export interface PipelineOptions {
  projectDir: string | null
  /** Overrides `EDIT_LOCK.waitMs`; tests inject it instead of the floored env seam. */
  waitMs?: number
  /** Where the lock reads its `CLAUDE_HOOK_LOCK_*` seams. */
  env?: Env
}

/**
 * The edit-check lane's whole run for one edited file.
 *
 * @example
 * runEditPipeline('/repo/pkg/src/a.ts', { projectDir: '/repo' })
 * // => { kind: 'allow' } when clean, { kind: 'block', reason: 'Checks after editing …' } otherwise
 */
export const runEditPipeline = (filePath: string, options: PipelineOptions): Verdict => {
  const wantsPrettier = PRETTIER_FILES.test(filePath)
  const wantsEslint = ESLINT_FILES.test(filePath)
  const wantsTsc = TSC_FILES.test(filePath)

  if (!wantsPrettier && !wantsEslint && !wantsTsc) return { kind: 'allow' }

  const pkgDir = findPackageDir(filePath, options.projectDir)

  if (!pkgDir) return { kind: 'allow' }

  const abs = resolve(filePath)
  const lock = acquireLock(pkgDir, { ...EDIT_LOCK, waitMs: options.waitMs ?? EDIT_LOCK.waitMs, env: options.env })

  // No lock => skip everything, prettier included: it is a whole-file writer, so running it unlocked
  // is the concurrent-truncation case itself.
  if (!lock) return skipped(abs, `another hook held the lock on ${pkgDir} for the whole wait`)
  if (!holdsLock(lock)) return skipped(abs, 'the lock was lost to a concurrent hook') // steal-and-restore; see lock.ts

  const run: PipelineRun = {
    target: { abs, pkgDir, wantsPrettier, wantsEslint, wantsTsc },
    sections: [],
    prettierReported: false,
  }

  try {
    runStages(run)
  } finally {
    releaseLock(lock) // latency only; correctness is lock.ts's stale-steal
  }

  // exit 2 + stderr is the only PostToolUse channel that BLOCKS (additionalContext reaches the model
  // but cannot stop the turn). Tool failures ride it too, kept honest by their section title so the
  // agent never gets a toolchain problem dressed as its bug.
  const report = run.sections.length > 0 ? formatReport(run.sections, { maxChars: 4000 }) : ''

  return report ? { kind: 'block', reason: `Checks after editing ${abs}:\n\n${report}` } : { kind: 'allow' }
}
