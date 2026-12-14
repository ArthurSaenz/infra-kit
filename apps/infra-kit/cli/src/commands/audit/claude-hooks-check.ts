import process from 'node:process'

import { HOOKS_REVISION } from 'src/lib/claude-hooks/hooks-revision'
import { defaultIkHookProbeDeps, probeIkHookLanes } from 'src/lib/claude-hooks/ik-hook-probe'
import type { IkHookProbeDeps } from 'src/lib/claude-hooks/ik-hook-probe'
import { ownedHooksBlock } from 'src/lib/claude-hooks/lane-table'
import type { HooksBlock } from 'src/lib/claude-hooks/lane-table'
import {
  LAUNCHER_RELATIVE_PATH,
  SETTINGS_RELATIVE_PATH,
  hasActiveClaudeHooks,
  lanesOfBlock,
  ownedBlockMatchesHeader,
  readClaudeHooksState,
  reconcileClaudeHooks,
} from 'src/lib/claude-hooks/settings-registration'
import type { ClaudeHooksState, ReconcileClaudeHooksResult } from 'src/lib/claude-hooks/settings-registration'
import type { PackageCheck, PackageValidationResult } from 'src/lib/package-validator'
import { loadFactoryConfig } from 'src/lib/vendor/factory-config'

/**
 * The running CLI as the check sees it. Tests inject another revision, block and launcher directory to
 * play an older or newer CLI without editing the constants.
 */
export interface ClaudeHooksCheckDeps {
  revision?: number
  block?: HooksBlock
  artifactDir?: string
  /** The vendor source's name, for the "regenerate there" hint in a target. */
  resolveSourceName?: () => Promise<string | null>
  /** Probes this machine's `ik-hook` before `--fix` registers a closed lane it would have to run. */
  probe?: IkHookProbeDeps
}

const PACKAGE_NAME = 'claude-hooks'

const FIX_COMMAND = '`ik audit --fix --root`'

const resolveFactorySource = async (): Promise<string | null> => {
  try {
    return (await loadFactoryConfig()).source
  } catch {
    return null
  }
}

const toResult = (root: string, checks: PackageCheck[]): PackageValidationResult => {
  return {
    packageDir: root,
    packageName: PACKAGE_NAME,
    checks,
    passed: checks.every((check) => {
      return check.status !== 'fail'
    }),
  }
}

const row = (status: PackageCheck['status'], message: string, name = 'claude-hooks'): PackageCheck => {
  return { name, status, message }
}

const reconcile = (root: string, write: boolean, deps: ClaudeHooksCheckDeps): ReconcileClaudeHooksResult => {
  return reconcileClaudeHooks({
    projectRoot: root,
    write,
    artifactDir: deps.artifactDir,
    revision: deps.revision ?? HOOKS_REVISION,
    block: deps.block,
  })
}

const REINSTALL = '`pnpm add -g infra-kit@latest`'

/**
 * Why `--fix` must not write `block` on this machine, or null. A closed lane whose `ik-hook` does not
 * run denies every Bash or Edit/Write call from the next session on, and a working-tree or `pnpm exec`
 * CLI puts no `ik-hook` on PATH — so the probe runs before the write, not afterwards in doctor.
 */
const ikHookRefusal = (deps: ClaudeHooksCheckDeps, block: HooksBlock): PackageCheck | null => {
  const closed = lanesOfBlock(block)
    .filter((entry) => {
      return entry.closed
    })
    .map((entry) => {
      return entry.lane
    })

  if (closed.length === 0) return null

  const known = probeIkHookLanes(deps.probe ?? defaultIkHookProbeDeps(process.env.PATH))

  if (known === null) {
    return row(
      'fail',
      `\`--fix\` refused: \`ik-hook --lanes\` does not run on this PATH, so the closed lane(s) ${closed.join(', ')} it would register would deny every Bash and Edit/Write call — install the CLI globally (${REINSTALL}), then re-run ${FIX_COMMAND}`,
    )
  }

  const missing = closed.filter((lane) => {
    return !known.has(lane)
  })

  if (missing.length === 0) return null

  return row(
    'fail',
    `\`--fix\` refused: this machine's ik-hook lacks the closed lane(s) ${missing.join(', ')} it would register, so they would deny every call — update the CLI (${REINSTALL}), then re-run ${FIX_COMMAND}`,
  )
}

/** Whether writing `block` registers a closed lane the settings do not register today. */
const addsClosedLane = (state: ClaudeHooksState, block: HooksBlock): boolean => {
  const present = new Set(
    state.lanes
      .filter((entry) => {
        return entry.closed
      })
      .map((entry) => {
        return entry.lane
      }),
  )

  return lanesOfBlock(block).some((entry) => {
    return entry.closed && !present.has(entry.lane)
  })
}

/**
 * A `--fix` write, reported as a pass when it landed and as the refusal otherwise. `probe` gates it on
 * a runnable `ik-hook` first: set for every write that installs or upgrades closed lanes.
 */
const fixRow = (root: string, deps: ClaudeHooksCheckDeps, done: string, probe: boolean): PackageCheck => {
  const refusal = probe ? ikHookRefusal(deps, deps.block ?? ownedHooksBlock()) : null

  if (refusal !== null) return refusal

  const result = reconcile(root, true, deps)

  if (result.status === 'written' || result.status === 'unchanged') return row('pass', done)

  return row('fail', result.message)
}

/**
 * Source with generated pieces (plan §4 rows 2-5). The committed header revision picks the row; the
 * comparison itself is a dry run of the generator, so "in sync" means exactly "`--fix` writes nothing".
 */
const checkSource = (root: string, state: ClaudeHooksState, fix: boolean, deps: ClaudeHooksCheckDeps): PackageCheck => {
  const cliRevision = deps.revision ?? HOOKS_REVISION
  const committed = state.header?.revision ?? null

  if (committed !== null && cliRevision < committed) {
    const refused = fix ? ' `--fix` refused: it never downgrades a launcher.' : ''

    return row(
      'warn',
      `${LAUNCHER_RELATIVE_PATH} is hooks-revision ${committed}, newer than this CLI's ${cliRevision} — update the CLI (\`pnpm add -g infra-kit@latest\`) before regenerating.${refused}`,
    )
  }

  if (committed !== null && cliRevision > committed) {
    if (fix) return fixRow(root, deps, `regenerated hooks-revision ${committed} → ${cliRevision}`, true)

    return row(
      'fail',
      `${LAUNCHER_RELATIVE_PATH} is hooks-revision ${committed}, this CLI generates ${cliRevision} — regenerate: ${FIX_COMMAND}, review, commit, then \`ik vendor sync\``,
    )
  }

  const dryRun = reconcile(root, false, deps)

  if (dryRun.status === 'unchanged')
    return row('pass', `the launcher and the hooks block match hooks-revision ${cliRevision}`)

  if (dryRun.status !== 'withheld') return row('fail', dryRun.message)

  if (fix) {
    const probe = addsClosedLane(state, deps.block ?? ownedHooksBlock())

    return fixRow(root, deps, `restored the generated ${dryRun.changes.join(' and ')}`, probe)
  }

  const what = dryRun.changes
    .map((change) => {
      return change === 'launcher' ? LAUNCHER_RELATIVE_PATH : `the owned hooks entries in ${SETTINGS_RELATIVE_PATH}`
    })
    .join(' and ')

  return row(
    'fail',
    `${what} differ from what hooks-revision ${cliRevision} generates — a hand edit; generated files are never edited by hand. Restore: ${FIX_COMMAND}`,
  )
}

/** Why a target's generated pieces do not hold together. Never compares with the running CLI. */
const targetProblems = (state: ClaudeHooksState): string[] => {
  if (state.settings.kind === 'unparseable') return [`${SETTINGS_RELATIVE_PATH} ${state.settings.reason}`]

  const problems: string[] = []

  if (state.launcher === null) {
    problems.push(`${LAUNCHER_RELATIVE_PATH} is missing next to generated hooks entries`)
  } else if (state.header === null) {
    problems.push(`${LAUNCHER_RELATIVE_PATH} has no \`@generated … hooks-revision\` header on line 1`)
  } else if (!ownedBlockMatchesHeader(state)) {
    problems.push(
      `the owned hooks entries in ${SETTINGS_RELATIVE_PATH} do not hash to the launcher header's block digest — they were edited after generation`,
    )
  }

  if (state.legacyCommands.length > 0) {
    problems.push(`legacy hook entries remain next to the generated ones: ${state.legacyCommands.join(', ')}`)
  }

  return problems
}

/**
 * Target with generated pieces (plan §4 row 6): self-referential, so a CLI older or newer than the one
 * that generated the block is green on it. `--fix` refuses: `vendor sync` owns these bytes.
 */
const checkTarget = async (
  state: ClaudeHooksState,
  fix: boolean,
  deps: ClaudeHooksCheckDeps,
): Promise<PackageCheck[]> => {
  const problems = targetProblems(state)

  if (problems.length === 0) {
    return [row('pass', `the hooks block matches the launcher header (hooks-revision ${state.header!.revision})`)]
  }

  const source = (await (deps.resolveSourceName ?? resolveFactorySource)()) ?? 'the vendor source repo'
  const remedy = `regenerate in ${source} with ${FIX_COMMAND}, then \`ik vendor sync\` into this repo`
  const prefix = fix ? '`--fix` refused in a vendor target' : 'vendor target'

  return problems.map((problem) => {
    return row('fail', `${problem} — ${prefix}: ${remedy}`)
  })
}

/**
 * Root-only: are the generated Claude Code hooks (launcher + owned `hooks` entries) intact?
 *
 * Returns null (no row) for a legacy-only repo — no launcher and no new-style entry — so the check
 * stays dormant until a repo is migrated. One exception reconciles plan AC7's "legacy-only source:
 * green, `--fix` migrates it": the check-only run of such a source is still null (green, exit code
 * unchanged), and only `--fix` there migrates it and reports the pass row. A source with no hooks at
 * all is never migrated: `--fix` must not install fail-closed hooks in a repo that never had any.
 */
export const checkClaudeHooks = async (
  root: string,
  fix: boolean,
  deps: ClaudeHooksCheckDeps = {},
): Promise<PackageValidationResult | null> => {
  const state = readClaudeHooksState(root)

  if (!hasActiveClaudeHooks(state)) {
    if (!fix || state.role !== 'source' || state.legacyCommands.length === 0) return null

    return toResult(root, [
      fixRow(root, deps, 'migrated the legacy hook entries to the generated launcher and block', true),
    ])
  }

  if (state.role === 'target') return toResult(root, await checkTarget(state, fix, deps))

  if (state.settings.kind === 'unparseable') {
    return toResult(root, [row('fail', `${SETTINGS_RELATIVE_PATH} ${state.settings.reason}`)])
  }

  return toResult(root, [checkSource(root, state, fix, deps)])
}
