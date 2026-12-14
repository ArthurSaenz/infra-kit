// Blocks edits to files that must not be hand-edited: the lockfile, anything under .git/, and this
// project's generated `.claude/hooks/` (the launcher that fronts the closed lanes).
import { lstatSync, readlinkSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import process from 'node:process'

import type { LaneModule, Verdict } from '../verdict'

// Substring matches, kept as they were for parity: `foo/.git/config` blocks, `.github/` does not.
export const PROTECTED_PATTERNS: readonly string[] = ['pnpm-lock.yaml', '.git/']

export const PROTECTED_BASE = join('.claude', 'hooks')

// Past this many links the walk gives up, as the kernel does with ELOOP (macOS stops at 32).
const MAX_LINK_HOPS = 40

const failClosed = (reason: string): Verdict => {
  return { kind: 'block', reason: `protect-files: ${reason} — failing closed.` }
}

const blocked = (filePath: string): Verdict => {
  return { kind: 'block', reason: `Blocked: ${filePath} is a protected file` }
}

/** Where a walk ended: a real path, or `null` when a link loop or an unreadable entry stopped it. */
interface Walk {
  real: string | null
  /** Every real directory the walk stood in, for the doubt rule in `liesUnderProtectedBase`. */
  visited: string[]
}

type Entry = { kind: 'missing' } | { kind: 'link'; target: string } | { kind: 'real'; path: string } | { kind: 'doubt' }

const inspect = (path: string): Entry => {
  try {
    if (lstatSync(path).isSymbolicLink()) return { kind: 'link', target: readlinkSync(path) }

    // `.native` because on macOS it also folds the letter case to the on-disk spelling.
    return { kind: 'real', path: realpathSync.native(path) }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code

    // A missing entry is what a Write creates; ENOTDIR (a file used as a dir) fails the write itself.
    return code === 'ENOENT' || code === 'ENOTDIR' ? { kind: 'missing' } : { kind: 'doubt' }
  }
}

const components = (path: string): string[] => {
  return path.split(sep).filter((part) => {
    return part !== '' && part !== '.'
  })
}

interface WalkState {
  current: string
  pending: string[]
  visited: string[]
  hops: number
  /** Once a component is missing, nothing below it can exist either. */
  missing: boolean
}

/** Advances the walk by one component; `false` when it cannot go on (a loop, an unreadable entry). */
const step = (state: WalkState, part: string): boolean => {
  if (part === '..') {
    state.current = dirname(state.current)
    // Back above the missing component: what follows may exist again.
    state.missing = false

    return true
  }

  const next = join(state.current, part)
  const entry: Entry = state.missing ? { kind: 'missing' } : inspect(next)

  if (entry.kind === 'doubt') return false

  if (entry.kind === 'link') {
    state.hops += 1
    state.pending.unshift(...components(entry.target))
    if (isAbsolute(entry.target)) state.current = sep

    return state.hops <= MAX_LINK_HOPS
  }

  state.missing = entry.kind === 'missing'
  state.current = entry.kind === 'real' ? entry.path : next
  state.visited.push(state.current)

  return true
}

/**
 * Resolves `path` the way the kernel does: one component at a time from `/`, following each symlink
 * BEFORE the components after it, so a `..` applies to the link's target, never to the spelling.
 * A missing component and everything after it stay as spelled (a Write creates them as named).
 */
export const walkReal = (path: string): Walk => {
  const absolute = isAbsolute(path) ? path : `${process.cwd()}${sep}${path}`
  const state: WalkState = { current: sep, pending: components(absolute), visited: [sep], hops: 0, missing: false }

  while (state.pending.length > 0) {
    if (!step(state, state.pending.shift()!)) return { real: null, visited: state.visited }
  }

  return { real: state.current, visited: state.visited }
}

const liesWithin = (path: string, dir: string): boolean => {
  return path === dir || path.startsWith(`${dir}${sep}`)
}

/** Whether one reading of `filePath` lands in `base`, or stops in doubt somewhere inside `project`. */
const landsInBase = (filePath: string, project: string, base: string): boolean => {
  const walk = walkReal(filePath)

  if (walk.real !== null) return walk.real.startsWith(`${base}${sep}`)

  return walk.visited.some((dir) => {
    return liesWithin(dir, project)
  })
}

/**
 * Whether `filePath` lands inside `<projectDir>/.claude/hooks/`, both sides resolved by `walkReal`.
 *
 * Two readings are checked, and either one blocks: the kernel's (`..` after each link, the raw
 * spelling) and the lexical one (`..` collapsed first), because the writing tool may normalise the
 * path with `path.resolve` before it opens it, and this lane cannot know which one it does.
 *
 * Doubt rule: a path the walk cannot finish (a link loop, an unreadable entry) blocks when the walk
 * stood anywhere inside the project dir before it stopped, since a link there can be re-pointed into
 * the base between this check and the write. One that never entered the project cannot reach the base
 * without passing through it, so it allows.
 */
export const liesUnderProtectedBase = (filePath: string, projectDir: string): boolean => {
  const project = walkReal(projectDir).real

  // An unresolvable project dir leaves no base to compare against; a closed lane then blocks.
  if (project === null) return true

  const base = walkReal(join(project, PROTECTED_BASE)).real ?? join(project, PROTECTED_BASE)

  return landsInBase(filePath, project, base) || landsInBase(resolve(filePath), project, base)
}

const decide = (rawPath: unknown, projectDir: string | null): Verdict => {
  if (!rawPath) return { kind: 'allow' }
  // The legacy hook could still block on an array here (`Array#includes`); one rule for every
  // non-string keeps that and never reads it as no path.
  if (typeof rawPath !== 'string') return failClosed('file_path is not a string')

  if (
    PROTECTED_PATTERNS.some((pattern) => {
      return rawPath.includes(pattern)
    })
  ) {
    return blocked(rawPath)
  }

  if (projectDir !== null && liesUnderProtectedBase(rawPath, projectDir)) return blocked(rawPath)

  return { kind: 'allow' }
}

export const run: LaneModule['run'] = (input, context) => {
  if (!input.ok) return failClosed('unparseable hook input')

  return decide(input.event.toolInput.file_path, context.projectDir)
}
