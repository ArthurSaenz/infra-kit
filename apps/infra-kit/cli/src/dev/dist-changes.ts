import { hash } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'

/**
 * A hash of a file read this soon after its last write is not reused: a second write can carry the same `ctime`,
 * because some kernels advance that clock only every few milliseconds.
 */
const FRESH_WRITE_MS = 100

/** How many loads in a row may overlap with a rewrite of the same bytes before that stops causing a restart. */
export const MAX_REPEATED_REWRITES = 3

/** `hash` is `null` when nobody can tell what the app read. */
interface FileState {
  ctimeMs: number
  hash: string | null
}

/** Every file that can hold code a backend runs, as it is at one moment. */
export type DistSnapshot = ReadonlyMap<string, FileState>

/** True for output no backend imports: compiled tests, their fixtures, and declarations. `file` is inside `distDir`. */
export const hasNoRuntimeCode = (file: string, distDir: string): boolean => {
  const segments = path.relative(distDir, file).split(path.sep)
  const name = segments.at(-1) ?? ''

  return (
    segments.includes('__tests__') ||
    name.includes('.test.') ||
    name.startsWith('_fixtures.') ||
    /\.d\.[cm]?ts$/.test(name)
  )
}

/** Build bookkeeping and source maps: rewritten on every build, and never code. */
export const matchesBuildByproduct = (file: string): boolean => {
  return file.endsWith('.tsbuildinfo') || file.endsWith('.map')
}

/** Of `files`, those that can hold code a backend runs. A file outside every one of `distDirs` counts. */
export const withRuntimeCode = (files: string[], distDirs: string[]): string[] => {
  return files.filter((file) => {
    const distDir = distDirs.find((dir) => {
      return file.startsWith(dir + path.sep)
    })

    return distDir === undefined || !hasNoRuntimeCode(file, distDir)
  })
}

/** Every file under `distDirs` that can hold code a backend runs. A directory that does not exist has none. */
const listCode = (distDirs: string[]): string[] => {
  return distDirs.flatMap((distDir) => {
    let entries: fs.Dirent[]

    try {
      entries = fs.readdirSync(distDir, { recursive: true, withFileTypes: true })
    } catch {
      return []
    }

    return entries
      .filter((entry) => {
        return !entry.isDirectory()
      })
      .map((entry) => {
        return path.join(entry.parentPath, entry.name)
      })
      .filter((file) => {
        return !matchesBuildByproduct(file) && !hasNoRuntimeCode(file, distDir)
      })
  })
}

/** What to do after a load that overlapped with writes. */
export interface LoadOverlap {
  /** Files the app may hold another version of; they count as changed until its next load. */
  recheck: string[]
  /** Files rewritten with the same bytes during too many loads in a row; they cause no more restarts. */
  gaveUp: string[]
}

/**
 * What every backend loaded from the watched `dist` directories, by content. `turbo` rewrites `dist` with the same
 * bytes whenever it restores a cached build, so a watcher event only means "compare again".
 */
// A load is recorded as a snapshot of ALL files, not of those the watcher reported: the new process reads the disk
// as it is, a write whose event is still on its way included. A record that missed that write would later call the
// file's way back to its old bytes "no change", and the app would keep serving the version in between.
export class DistChanges {
  private readonly loaded = new Map<string, DistSnapshot>()
  /** Per app, how many of its last loads in a row overlapped with a rewrite of the same bytes. */
  private readonly repeats = new Map<string, number>()
  private readonly hashes = new Map<string, FileState>()

  /** The files under `distDirs` now. Only files written since the last snapshot are read. */
  snapshot(distDirs: string[]): DistSnapshot {
    return new Map(
      listCode(distDirs).flatMap((file) => {
        const state = this.readState(file)

        return state ? [[file, state] as const] : []
      }),
    )
  }

  /** `app` is about to load `snapshot`. Take the snapshot BEFORE the process starts. */
  recordLoad(app: string, snapshot: DistSnapshot): void {
    this.loaded.set(app, snapshot)
  }

  /** The files under `distDirs` whose bytes in `snapshot` are not what `app` loaded. */
  changedFiles(app: string, snapshot: DistSnapshot, distDirs: string[]): string[] {
    const loaded = this.loaded.get(app) ?? new Map<string, FileState>()

    return this.compare(loaded, snapshot, distDirs, (before, after) => {
      return before?.hash == null || before.hash !== after?.hash
    })
  }

  /**
   * Call it when `app` has loaded: finds what was written under `distDirs` since its snapshot, while it loaded.
   * Which version of those files the app read is unknown.
   */
  // By `ctime`, not by hash: a file that went A → B → A during the load hashes the same while the app holds B. The
  // kernel stamps `ctime` on every write, and no build tool can set it back.
  settleLoad(app: string, distDirs: string[]): LoadOverlap {
    const loaded = this.loaded.get(app) ?? new Map<string, FileState>()
    const now = this.snapshot(distDirs)

    const touched = this.compare(loaded, now, distDirs, (before, after) => {
      return before?.ctimeMs !== after?.ctimeMs
    })

    const rewritten = touched.filter((file) => {
      return loaded.get(file)?.hash != null && loaded.get(file)?.hash === now.get(file)?.hash
    })

    const repeats = rewritten.length > 0 ? (this.repeats.get(app) ?? 0) + 1 : 0

    this.repeats.set(app, repeats)

    // An app that writes into its own `dist` as it boots would otherwise restart for ever.
    const gaveUp = repeats > MAX_REPEATED_REWRITES ? rewritten : []

    const recheck = touched.filter((file) => {
      return !gaveUp.includes(file)
    })

    this.loaded.set(
      app,
      new Map([
        ...loaded,
        ...recheck.map((file) => {
          return [file, { ctimeMs: 0, hash: null }] as const
        }),
      ]),
    )

    return { recheck, gaveUp }
  }

  /** The files under `distDirs` of either snapshot for which `differs`. */
  private compare(
    before: DistSnapshot,
    after: DistSnapshot,
    distDirs: string[],
    differs: (before: FileState | undefined, after: FileState | undefined) => boolean,
  ): string[] {
    return [...new Set([...before.keys(), ...after.keys()])].filter((file) => {
      const isWatched = distDirs.some((dir) => {
        return file.startsWith(dir + path.sep)
      })

      return isWatched && differs(before.get(file), after.get(file))
    })
  }

  private readState(file: string): FileState | undefined {
    // Before the bytes: a write in between then shows as a newer `ctime` in the next snapshot.
    const ctimeMs = fs.statSync(file, { throwIfNoEntry: false })?.ctimeMs

    if (ctimeMs === undefined) return undefined

    const known = this.hashes.get(file)

    if (known?.ctimeMs === ctimeMs) return known

    let state: FileState

    try {
      state = { ctimeMs, hash: hash('sha1', fs.readFileSync(file)) }
    } catch {
      return undefined
    }

    if (Date.now() - ctimeMs > FRESH_WRITE_MS) this.hashes.set(file, state)

    return state
  }
}
