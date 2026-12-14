// Every advisory Bash rule, in one lane. First block wins; a guard that throws fails open. The deploy
// guard is a separate process on purpose: this lane's failures must never reach a deny.
import process from 'node:process'

import type { LaneModule, Verdict } from '../verdict'
import { HEAD_PREFIX, argvAfterPrefix, splitIntoSegments } from './segments'

export type GuardDecision = { action: 'block'; message: string } | { action: 'advise'; context: string }

export interface Guard {
  name: string
  /** `segment`: checked once per `&&`/`;`/`|` segment. Absent: checked against the whole line. */
  scope?: 'segment'
  check: (command: string) => GuardDecision | null
}

// ------------------------------------------------------------------ doppler

// Gated on the SUBCOMMAND: `secrets get X` prints values without `--plain` too.
export const RE_DOPPLER_SECRETS = new RegExp(`${HEAD_PREFIX}doppler\\s+secrets(?=\\s|$)`, 'i')

export const DOPPLER_MESSAGE = [
  '`doppler secrets` prints secret values to stdout, and stdout is kept in this transcript',
  "permanently. Load env the repo's way instead:",
  '    doppler secrets download --no-file   ->  ik env-load -c <config>',
  '    doppler secrets get X --plain        ->  ik env-load -c <config>, then read it in-process',
  '',
  '`ik env-load` runs the same download and prints a 0600 file path to source, not the values.',
  'To inspect without values: `ik env-status`.',
  '',
  'If a human genuinely needs one value, they run `doppler secrets get X --plain` in their own',
  'terminal or read it from the Doppler dashboard. This rule binds agents only.',
].join('\n')

export const doppler: Guard = {
  name: 'doppler',
  scope: 'segment',
  check(command) {
    if (RE_DOPPLER_SECRETS.test(command)) return { action: 'block', message: DOPPLER_MESSAGE }

    return null
  },
}

// ------------------------------------------------------------------ destructive

interface RemoveFlags {
  recursive: boolean
  force: boolean
}

const removeFlagsOf = (token: string): RemoveFlags => {
  if (token.startsWith('--')) {
    return { recursive: token.toLowerCase() === '--recursive', force: token.toLowerCase() === '--force' }
  }

  const flags = token.slice(1)

  // eslint-disable-next-line regexp/use-ignore-case -- verbatim from the legacy hook: parity (plan S3) outranks the shorter spelling
  return { recursive: /[rR]/.test(flags), force: /f/.test(flags) }
}

// Every flag token, not just the one after `rm` — catches `rm -f -r ./dist`. `-r` alone is routine.
export const matchesForceRecursiveRemove = (argv: readonly string[]): boolean => {
  if (argv[0]?.toLowerCase() !== 'rm') return false

  const flags = argv
    .slice(1)
    .filter((token) => {
      return token.startsWith('-')
    })
    .map(removeFlagsOf)

  return (
    flags.some((flag) => {
      return flag.recursive
    }) &&
    flags.some((flag) => {
      return flag.force
    })
  )
}

export const RE_GIT_PUSH = new RegExp(`${HEAD_PREFIX}git\\s+push\\b`, 'i')
// Bare force only; `--force-with-lease` continues past the lookahead.
export const RE_FORCE_FLAG = /(^|\s)(-f|--force)(?=\s|$)/
// `git push origin +main` is the same force push in refspec form.
export const RE_FORCE_REFSPEC = /\s\+[\w./:-]+(?=\s|$)/

// Own prefix, like the worktree guard: HEAD_PREFIX does not swallow `-C <path>`.
const GIT_HEAD = String.raw`${HEAD_PREFIX}git\s+(-C\s+\S+\s+)*`

// These discard uncommitted work with no undo, and the working tree is often shared: several
// sessions edit one checkout, so a whole-tree reset deletes another session's hunks too.
export const RE_GIT_RESET_HARD = new RegExp(String.raw`${GIT_HEAD}reset\b.*\s--hard(?=\s|$)`, 'i')
// `git clean` deletes only with a force flag; `-n` / `--dry-run` lists and deletes nothing.
export const RE_GIT_CLEAN = new RegExp(String.raw`${GIT_HEAD}clean\b`, 'i')
export const RE_CLEAN_FORCE = /\s(-[a-eg-z]*f[a-z]*|--force)(?=\s|$)/i
export const RE_CLEAN_DRY_RUN = /\s(-[a-mo-z]*n[a-z]*|--dry-run)(?=\s|$)/i
// Whole-tree pathspecs only (`.`, `:/`, `*`): `git restore src/a.ts` names what it discards.
export const RE_GIT_DISCARD_ALL = new RegExp(String.raw`${GIT_HEAD}(checkout|restore)\b.*\s(\.|:/|\*)(?=\s|$)`, 'i')
// `git restore --staged .` only unstages; with `--worktree` beside it the files are overwritten too.
export const RE_RESTORE_STAGED = /\s(--staged|-S)(?=\s|$)/
export const RE_RESTORE_WORKTREE = /\s(--worktree|-W)(?=\s|$)/

const discardsWholeTree = (command: string): boolean => {
  if (RE_GIT_RESET_HARD.test(command)) return true
  if (RE_GIT_CLEAN.test(command)) return RE_CLEAN_FORCE.test(command) && !RE_CLEAN_DRY_RUN.test(command)
  if (!RE_GIT_DISCARD_ALL.test(command)) return false

  return !RE_RESTORE_STAGED.test(command) || RE_RESTORE_WORKTREE.test(command)
}

export const DISCARD_MESSAGE = [
  'Blocked: this discards uncommitted work across the whole tree, with no undo. Other sessions may',
  'have uncommitted changes in this checkout.',
  '    one file:        git restore <path>     (name each path you mean to discard)',
  '    set work aside:  git stash push -m "<why>" -- <paths>',
  '    see what goes:   git status --short     /     git clean -n',
  'If the whole tree must be reset, ask the user to run the command themselves.',
].join('\n')

// Near-dead after anchoring; mostly heredocs fed to a SQL client.
export const RE_SQL = new RegExp(`${HEAD_PREFIX}(drop\\s+(table|database)\\b|truncate\\s)`, 'i')

export const destructive: Guard = {
  name: 'destructive',
  scope: 'segment',
  check(command) {
    if (matchesForceRecursiveRemove(argvAfterPrefix(command))) {
      return { action: 'block', message: 'Blocked: recursive force-remove.' }
    }

    if (RE_GIT_PUSH.test(command) && (RE_FORCE_FLAG.test(command) || RE_FORCE_REFSPEC.test(command))) {
      return {
        action: 'block',
        message: 'Blocked: force push. Use --force-with-lease, which refuses when the remote has moved.',
      }
    }

    if (discardsWholeTree(command)) return { action: 'block', message: DISCARD_MESSAGE }

    if (RE_SQL.test(command)) {
      return { action: 'block', message: 'Blocked: destructive SQL (drop/truncate).' }
    }

    return null
  },
}

// ------------------------------------------------------------------ package-manager

// `(?=\s|$)` not `\b`, which sits happily before the hyphen in `npm-run-all`.
export const RE_FOREIGN_PM = new RegExp(`${HEAD_PREFIX}(npm|yarn|npx)(?=\\s|$)`, 'i')

export const PM_MESSAGE = [
  'This is a pnpm workspace — npm and yarn write a competing lockfile and a node_modules layout',
  'pnpm did not plan. Use pnpm instead:',
  '    npm install / npm i / npm ci   ->  pnpm install',
  '    npm add x / yarn add x         ->  pnpm add x',
  '    npm run x / yarn x             ->  pnpm run x',
  '    npm exec x / npx x             ->  pnpm exec x   (or pnpm dlx x)',
].join('\n')

export const packageManager: Guard = {
  name: 'package-manager',
  scope: 'segment',
  check(command) {
    if (RE_FOREIGN_PM.test(command)) return { action: 'block', message: PM_MESSAGE }

    return null
  },
}

// ------------------------------------------------------------------ style

// Whole-line by design: `(?!.*\|)` allows `grep foo | wc -l`, segmenting would strip the pipe.
export const STYLE_SUGGESTIONS: readonly (readonly [RegExp, string])[] = [
  [/^grep\b(?!.*\|)/, "Prefer 'rg' (ripgrep) over 'grep' — faster, and it respects .gitignore."],
  [/^find\s+\S+\s+-name\b/, "Prefer 'rg --files | rg pattern' over 'find -name'."],
]

export const style: Guard = {
  name: 'style',
  check(command) {
    const tips = STYLE_SUGGESTIONS.filter(([re]) => {
      return re.test(command)
    }).map(([, tip]) => {
      return `* ${tip}`
    })

    if (tips.length > 0) return { action: 'advise', context: tips.join('\n') }

    return null
  },
}

// ------------------------------------------------------------------ dev-server

// Agents start dev servers through `ik dev` only: its ports are per-worktree, so a run in a feature
// worktree never collides with the human's checkout. `pnpm dev` is blocked because consumers' scripts
// behind it vary per package (`vite`, a bare turbo run) and skip that port allocation.
// From a non-TTY Bash `ik dev` skips the wizard and starts every app, and it never exits — hence the
// advice to name an app and background it.
// `(?=[\s:]|$)` keeps `dev-status` (the read-only probe) and `devtools` out while `dev:client` stays in.
// Known limits: `pnpm --filter x dev`, `turbo run dev` and `./node_modules/.bin/ik dev` are not
// head-matched; and the quote-blind splitter makes `echo "a; pnpm dev --watch"` a block (same trade
// the package-manager guard accepts).
export const RE_PNPM_DEV = new RegExp(String.raw`${HEAD_PREFIX}pnpm\s+(run\s+)?dev(?=[\s:]|$)`, 'i')
export const RE_IK_DEV = new RegExp(String.raw`${HEAD_PREFIX}(pnpm\s+(exec\s+)?)?(infra-kit|ik)\s+dev(?=[\s:]|$)`, 'i')

export const PNPM_DEV_MESSAGE = [
  'Start dev servers through infra-kit, not `pnpm dev`: `ik dev <app|preset>` (or `infra-kit dev …`).',
  'It allocates this worktree’s own ports, so it never collides with another checkout.',
].join('\n')

// Interpolated, not spelled out: program.test.ts reads every backticked `ik …` span as a command
// path, and an app name is an argument, not a subcommand.
const EXAMPLE_APP = 'client'

export const IK_DEV_CONTEXT = [
  '`ik dev` never exits: run it with `run_in_background: true`, and name an app or preset',
  `(\`ik dev ${EXAMPLE_APP}\`) — with no name a non-TTY run starts every app.`,
  'Read URLs and health with `ik dev-status --json --agent`; stop it with TaskStop when done.',
].join('\n')

export const devServer: Guard = {
  name: 'dev-server',
  scope: 'segment',
  check(command) {
    if (RE_IK_DEV.test(command)) return { action: 'advise', context: IK_DEV_CONTEXT }
    if (RE_PNPM_DEV.test(command)) return { action: 'block', message: PNPM_DEV_MESSAGE }

    return null
  },
}

// ------------------------------------------------------------------ worktree

// Path-independent: `add ../my-branch` skips infra-kit's setup precisely BY landing outside the
// managed dir. Own prefix, since HEAD_PREFIX does not swallow `-C <path>`.
export const GIT_PREFIX = String.raw`^([A-Za-z_][A-Za-z0-9_]*=[^ ]+ +)*git +(-C +[^ ]+ +|--git-dir=[^ ]+ +)*worktree +`

// eslint-disable-next-line regexp/prefer-w -- GIT_PREFIX stays verbatim from the legacy hook (parity, plan S3)
export const RE_MANAGED = new RegExp(`${GIT_PREFIX}(add|remove)\\b`)
// eslint-disable-next-line regexp/prefer-w -- GIT_PREFIX stays verbatim from the legacy hook (parity, plan S3)
export const RE_LIST = new RegExp(`${GIT_PREFIX}list\\b`)

export const WORKTREE_BLOCK_MSG =
  "Use infra-kit instead of raw 'git worktree add/remove'. To start a feature, `infra-kit feature create <name> --json --agent` creates the branch and pushes it to origin, then `infra-kit worktrees add --feature <name> --json --agent` opens it (a bare `--feature` lists the branches that can be opened). Release worktrees: `infra-kit worktrees add --versions <v> --json --agent`. Removal: `infra-kit worktrees remove --json --agent`. All are confirm-gated — the first run previews the plan and exits; re-run the same argv with `--yes` to execute. Raw git skips infra-kit's setup (pnpm install, IDE open, release description), which is why the branch works but the worktree is half-configured. If you are inside a linked worktree, cd to the main checkout first. If you truly want an unmanaged throwaway worktree, ask the user to run the git command themselves."

export const WORKTREE_ADVISE_MSG =
  '`ik worktrees list --json --agent` returns a structured summary of release worktrees (version, release type, Jira description) and feature/* worktrees. Prefer it; keep using `git worktree list` when you need the full inventory (ad-hoc worktrees, the main checkout, paths or HEADs), which infra-kit does not cover.'

export const worktree: Guard = {
  name: 'worktree',
  scope: 'segment',
  check(command) {
    if (RE_MANAGED.test(command)) return { action: 'block', message: WORKTREE_BLOCK_MSG }
    if (RE_LIST.test(command)) return { action: 'advise', context: WORKTREE_ADVISE_MSG }

    return null
  },
}

// ------------------------------------------------------------------ dispatcher

// `doppler` first: when a command trips two guards, the one about secrets is worth showing.
export const GUARDS: readonly Guard[] = [doppler, destructive, packageManager, style, devServer, worktree]

const decide = (guard: Guard, command: string, segments: readonly string[]): GuardDecision | null => {
  const inputs = guard.scope === 'segment' ? segments : [command]
  let advice: GuardDecision | null = null

  // A later segment's block must win over an earlier one's advice: `ik dev && pnpm dev`.
  for (const text of inputs) {
    const decision = guard.check(text)

    if (decision?.action === 'block') return decision
    advice ??= decision
  }

  return advice
}

/** `reportFailure` receives a guard that threw; the guard is skipped, never turned into a block. */
export const decideCommand = (
  command: string,
  reportFailure: (guard: Guard, error: unknown) => void = () => {},
  guards: readonly Guard[] = GUARDS,
): Verdict => {
  const segments = splitIntoSegments(command)
  let advice: string | null = null

  for (const guard of guards) {
    let decision: GuardDecision | null

    try {
      decision = decide(guard, command, segments)
    } catch (error) {
      reportFailure(guard, error)
      continue
    }

    if (decision?.action === 'block') return { kind: 'block', reason: decision.message }
    if (decision?.action === 'advise' && advice === null) advice = decision.context
  }

  return advice === null ? { kind: 'allow' } : { kind: 'context', text: advice, hookEventName: 'PreToolUse' }
}

// stderr, not a verdict field: the note is for a human reading the hook log, and the verdict of an
// open lane must stay the guards' own.
const writeFailure = (guard: Guard, error: unknown): void => {
  process.stderr.write(`bash-guard: guard "${guard.name}" failed open: ${(error as Error)?.message ?? String(error)}\n`)
}

export const run: LaneModule['run'] = (input) => {
  // A malformed event: advisory guards fail open.
  if (!input.ok) return { kind: 'allow' }
  if (input.event.toolName !== 'Bash' || !input.event.command) return { kind: 'allow' }

  return decideCommand(input.event.command, writeFailure)
}
