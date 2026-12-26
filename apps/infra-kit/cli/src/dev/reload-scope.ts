/**
 * What `infra-kit dev --watch` can and cannot actually hot-reload.
 *
 * The backends run IN-PROCESS, and a watch restart re-`import()`s each serverless handler ENTRY module
 * with a fresh cache-busting query ({@link file://./serverless-local-run.ts}). Node's ESM module registry
 * is keyed by fully-resolved URL and lives for the whole process, so those entry modules are the ONLY
 * ones ever re-evaluated: everything they import — shared `packages/*` and the app's own service/util
 * modules — stays frozen at the version first loaded. Closing and rebinding fastify does not change that;
 * only a new process does.
 *
 * So a dist change is hot-reloadable exactly when the changed file IS one of that app's handler entry
 * files. This module answers that question so the runner can stop printing `✅ Restarted` over a reload
 * that provably did not happen — the unearned green that sends people hunting for "where the stale copy
 * is loaded from" instead of just restarting.
 */
import * as fs from 'node:fs'
import { createRequire } from 'node:module'
import * as path from 'node:path'
import { parse as parseYaml } from 'yaml'

import { splitHandler } from './serverless-manifest.js'

/** Memoised entry set for one app, invalidated when its `serverless.yml` mtime moves. */
interface CachedEntries {
  entries: Set<string>
  mtimeMs: number
}

const entryCache = new Map<string, CachedEntries>()

/** Drop every memoised entry set. Tests only — a session never needs it (the cache self-invalidates). */
export const resetHandlerEntryCache = (): void => {
  entryCache.clear()
}

/**
 * Parse `serverless.yml` into the absolute paths of the compiled handler files it declares.
 *
 * The `handler` string is `<filepath>.<exportName>` (e.g. `dist/handler.ping`), and the runtime imports
 * `<appPath>/<filepath>.js` — so {@link splitHandler} is shared with `ServerlessLocalRun`.
 * Sharing it is the point: if the two ever disagreed, this module would vouch for a file the runtime
 * never re-imports. Unreadable or malformed YAML yields an empty set, which is the conservative answer
 * (nothing is hot-reloadable → the runner warns rather than claiming a reload it cannot back).
 */
const parseHandlerEntries = (ymlPath: string, appPath: string): Set<string> => {
  const entries = new Set<string>()

  let data: { functions?: Record<string, { handler?: string } | null> } | null

  try {
    data = parseYaml(fs.readFileSync(ymlPath, 'utf8')) as typeof data
  } catch {
    return entries
  }

  for (const funcDef of Object.values(data?.functions ?? {})) {
    const handler = funcDef?.handler

    if (typeof handler !== 'string') continue

    const { filepath } = splitHandler(handler)

    if (filepath === '') continue

    entries.add(path.normalize(path.join(appPath, `${filepath}.js`)))
  }

  return entries
}

/**
 * Absolute paths of `appPath`'s compiled handler entry files, memoised on its `serverless.yml` mtime.
 *
 * The mtime key (rather than a plain memo) keeps a route added mid-session honest: the runner re-reads
 * once the file changes. A missing `serverless.yml` returns an empty set — the app declares no entries we
 * can vouch for, so nothing counts as hot-reloadable.
 *
 * @example
 * readHandlerEntries('/repo/apps/omega/api') // => Set { '/repo/apps/omega/api/dist/handler.js' }
 */
export const readHandlerEntries = (appPath: string): Set<string> => {
  const ymlPath = path.join(appPath, 'serverless.yml')

  let mtimeMs: number

  try {
    mtimeMs = fs.statSync(ymlPath).mtimeMs
  } catch {
    return new Set()
  }

  const cached = entryCache.get(appPath)

  if (cached && cached.mtimeMs === mtimeMs) return cached.entries

  const entries = parseHandlerEntries(ymlPath, appPath)

  entryCache.set(appPath, { entries, mtimeMs })

  return entries
}

/**
 * Will a watch restart actually pick up this change? True only when the changed file IS a handler entry
 * of `appPath` — the one module the restart re-imports. Every other dist file (a service the handler
 * imports, a shared package) answers `false`: the restart runs, and Node keeps serving the copy already
 * in its registry.
 *
 * @example
 * isHotReloadableChange('/repo/apps/omega/api/dist/handler.js', '/repo/apps/omega/api')  // => true
 * isHotReloadableChange('/repo/apps/omega/api/dist/services/x.js', '/repo/apps/omega/api') // => false
 */
export const canHotReload = (changedPath: string, appPath: string): boolean => {
  return readHandlerEntries(appPath).has(path.normalize(changedPath))
}

/** How many stale file names a warning names before collapsing the rest into a count. */
const MAX_NAMED_STALE = 2

/**
 * Render stale file paths for a one-line warning: up to {@link MAX_NAMED_STALE} basenames, then
 * `+N more`. Basenames because the full dist path is long, noisy, and the developer already knows
 * which file they just saved.
 *
 * @example
 * describeStaleFiles(['/a/dist/x.js', '/a/dist/y.js', '/a/dist/z.js']) // => 'x.js, y.js (+1 more)'
 */
export const describeStaleFiles = (files: string[]): string => {
  const named = files.slice(0, MAX_NAMED_STALE).map((f) => {
    return path.basename(f)
  })

  const rest = files.length - named.length

  return rest > 0 ? `${named.join(', ')} (+${rest} more)` : named.join(', ')
}

/** One restart target, as far as stale-file reporting cares. */
export interface RestartScope {
  appPath: string
  reloadsInPlace: boolean
  /** The restart also replaced a child process (a mixed package's Web Function, or a whole web package). */
  ownsChild: boolean
}

const liesInside = (file: string, dir: string): boolean => {
  const relative = path.relative(dir, file)

  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative)
}

/**
 * Of the changed files, the ones an in-place reload could still be serving from an old module. A target
 * whose restart replaced its whole process serves new code, so its own files are dropped; with no
 * in-place target at all, nothing can be stale.
 *
 * A file outside every target (a shared package's dist) is kept while any in-place target restarted:
 * that target may depend on it.
 *
 * @example
 * const web = { appPath: '/r/apps/w/api', reloadsInPlace: false, ownsChild: true }
 * filesServedInPlace(['/r/apps/w/api/dist/s.js'], [web]) // => []
 */
export const filesServedInPlace = (changed: string[], targets: RestartScope[]): string[] => {
  if (
    !targets.some((t) => {
      return t.reloadsInPlace
    })
  ) {
    return []
  }

  const replaced = targets.filter((t) => {
    return !t.reloadsInPlace
  })

  return changed.filter((file) => {
    return !replaced.some((t) => {
      return liesInside(file, t.appPath)
    })
  })
}

/** Whether this process holds `file` as a CommonJS module. `require` caches by filename and never loads it again. */
const hasRequireCached = (file: string): boolean => {
  const { cache } = createRequire(import.meta.url)

  try {
    return fs.realpathSync(file) in cache
  } catch {
    return file in cache
  }
}

/**
 * For a changed file the generation hook did not re-resolve: is a mixed package's new child the only thing that
 * can serve it? Then it is fresh, not stale. It needs proof that the hook works, so every target that could serve
 * the file must have had a handler entry re-resolved; without that the file stays stale.
 */
// The hook re-resolves the whole ES module graph of each entry. So with an entry re-resolved, a file that was
// not is one the emulator does not load, unless a cached CommonJS module holds it.
export const matchesNewChildOnly = (
  file: string,
  targets: RestartScope[],
  bustedUnder: (path: string) => boolean,
): boolean => {
  if (hasRequireCached(file)) return false

  const inPlace = targets.filter((t) => {
    return t.reloadsInPlace
  })

  const owners = inPlace.filter((t) => {
    return liesInside(file, t.appPath)
  })

  // A shared package lies in no target, so any of them may load it.
  const candidates = owners.length > 0 ? owners : inPlace

  return (
    candidates.length > 0 &&
    candidates.every((t) => {
      return t.ownsChild && [...readHandlerEntries(t.appPath)].some(bustedUnder)
    })
  )
}
