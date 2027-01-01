import { existsSync, readFileSync, realpathSync } from 'node:fs'
import path from 'node:path'

import { getMainRepoRoot, revParseVerify } from 'src/integrations/git'

import { readManifest } from '../manifest'
import { VENDOR_DIR } from '../skip-sets'
import { fingerprintOnDisk, fingerprintSourceFile } from './fingerprint'
import { runGit, splitNul } from './git'
import { entryScopes, pruneConflicts } from './modules'
import {
  VENDOR_MANIFEST_PATH,
  VENDOR_README_PATH,
  hasExcludedSegment,
  rebasePath,
  resolveCopyEntries,
  withoutExcluded,
} from './paths'
import { guardedPaths } from './plan'
import { vendorReadme } from './readme'
import { listTrackedFiles } from './tracked-files'
import type {
  ChangelogFacts,
  EntryScope,
  SourceFacts,
  SyncSpec,
  TargetEntryFacts,
  TargetFacts,
  TargetRef,
} from './types'

/**
 * Gather everything the plan needs from the source repo: HEAD, its repo name, and the fingerprinted tracked
 * set of every copy entry. Takes the root explicitly so nothing depends on `process.cwd()`.
 */
export const probeSource = async (sourceRoot: string, spec: SyncSpec): Promise<SourceFacts> => {
  const exclude = spec.exclude ?? []
  const headSha = (await runGit(sourceRoot, ['rev-parse', 'HEAD'])).trim()
  const mainRoot = await getMainRepoRoot(sourceRoot)

  const entries = await Promise.all(
    resolveCopyEntries(spec).map(async (entry) => {
      const tracked = await listTrackedFiles(sourceRoot, entry.path, exclude)

      return {
        entry,
        files: tracked.map((file) => {
          return fingerprintSourceFile(sourceRoot, file)
        }),
      }
    }),
  )

  return {
    root: sourceRoot,
    selfRoots: [...new Set([realpathSync(sourceRoot), realpathSync(mainRoot)])],
    name: path.basename(mainRoot),
    headSha,
    entries,
    exclude,
  }
}

/**
 * Parse `git status --porcelain -z` into paths. A rename or copy record is followed by its origin path as a
 * separate record, which is skipped so it is not mistaken for a status line.
 *
 * @example
 * parsePorcelainZ(' M a.ts\0?? b.ts\0') // => ['a.ts', 'b.ts']
 */
export const parsePorcelainZ = (stdout: string): string[] => {
  const records = splitNul(stdout)[Symbol.iterator]()
  const paths: string[] = []

  for (const record of records) {
    paths.push(record.slice(3))

    if (/^[RC]|^.[RC]/u.test(record)) records.next()
  }

  return paths
}

const dirtyPaths = async (source: SourceFacts, scopes: readonly EntryScope[], root: string): Promise<string[]> => {
  const guarded = guardedPaths(source, scopes)

  if (guarded.length === 0) return []

  const stdout = await runGit(root, [
    '--literal-pathspecs',
    'status',
    '--porcelain',
    '-z',
    '--untracked-files=all',
    '--',
    ...guarded,
  ])

  // An excluded path is never written or deleted, so its state cannot block the sync.
  return parsePorcelainZ(stdout).filter((dirtyPath) => {
    return !hasExcludedSegment(dirtyPath, source.exclude)
  })
}

const probeEntries = async (
  source: SourceFacts,
  scopes: readonly EntryScope[],
  root: string,
): Promise<TargetEntryFacts[]> => {
  return Promise.all(
    source.entries.map(async ({ entry, files }, index) => {
      const scope = scopes[index]!
      const tracked = await listTrackedFiles(root, entry.target, source.exclude)
      const onDisk: TargetEntryFacts['onDisk'] = {}
      // Only a copied entry is compared byte for byte; a pruned or released one never writes.
      const compared = scope === 'sync' ? files : []

      for (const file of withoutExcluded(compared, source.exclude)) {
        const targetPath = rebasePath(file.path, entry)

        onDisk[targetPath] = fingerprintOnDisk(path.join(root, targetPath))
      }

      return {
        target: entry.target,
        scope,
        tracked: tracked.map((file) => {
          return file.path
        }),
        onDisk,
      }
    }),
  )
}

const headVendorMeta = async (root: string): Promise<string[]> => {
  try {
    const args = [
      '--literal-pathspecs',
      'ls-tree',
      '-z',
      '--name-only',
      'HEAD',
      '--',
      VENDOR_README_PATH,
      VENDOR_MANIFEST_PATH,
    ]

    return splitNul(await runGit(root, args))
  } catch {
    // Unborn HEAD: nothing is committed, so nothing is recoverable by checkout.
    return []
  }
}

const readManifestMeta = (root: string): { commit: string; source: string } | null => {
  try {
    const { commit, source } = readManifest(path.join(root, VENDOR_DIR))

    return { commit, source }
  } catch {
    return null
  }
}

const probeChangelog = async (
  source: SourceFacts,
  scopes: readonly EntryScope[],
  manifestSha: string | null,
): Promise<ChangelogFacts> => {
  if (manifestSha === null) return { kind: 'unknown-sha' }

  if ((await revParseVerify(source.root, manifestSha)) === null) return { kind: 'unresolvable', sha: manifestSha }

  const copyPaths = source.entries
    .filter((_facts, index) => {
      return scopes[index] === 'sync'
    })
    .map(({ entry }) => {
      return entry.path
    })

  if (copyPaths.length === 0) return { kind: 'log', sha: manifestSha, lines: [] }

  const stdout = await runGit(source.root, [
    '--literal-pathspecs',
    'log',
    '--oneline',
    `${manifestSha}..HEAD`,
    '--',
    ...copyPaths,
  ])

  const lines = stdout.split('\n').filter((line) => {
    return line.length > 0
  })

  return { kind: 'log', sha: manifestSha, lines }
}

const readmeIsCurrent = (root: string, sourceName: string): boolean => {
  try {
    return readFileSync(path.join(root, VENDOR_README_PATH), 'utf8') === vendorReadme(sourceName)
  } catch {
    return false
  }
}

const gitToplevel = async (root: string): Promise<{ toplevel: string } | { reason: string }> => {
  try {
    return { toplevel: (await runGit(root, ['rev-parse', '--show-toplevel'])).trim() }
  } catch (error) {
    const stderr = String((error as { stderr?: unknown }).stderr ?? error)

    return { reason: stderr.trim().split('\n')[0] ?? 'git rev-parse failed' }
  }
}

const currentBranch = async (root: string): Promise<string> => {
  try {
    return (await runGit(root, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim()
  } catch {
    return 'HEAD'
  }
}

/**
 * Gather one target's facts. Order matters only for the cheap exits: a missing checkout, the source itself
 * and a non-repo are decided before any status or diff probe runs.
 */
export const probeTarget = async (source: SourceFacts, ref: TargetRef): Promise<TargetFacts> => {
  if (!existsSync(ref.root)) return { ...ref, kind: 'missing' }

  const realRoot = realpathSync(ref.root)

  if (source.selfRoots.includes(realRoot)) return { ...ref, kind: 'source' }

  const top = await gitToplevel(ref.root)

  if ('reason' in top) return { ...ref, kind: 'not-git', reason: top.reason }
  if (realpathSync(top.toplevel) !== realRoot) {
    return { ...ref, kind: 'not-git', reason: `it sits inside the repo at ${top.toplevel}` }
  }

  const scopes = entryScopes(source.entries, ref.selection ?? { kind: 'all' })

  if ('reason' in scopes) return { ...ref, kind: 'bad-selection', reason: scopes.reason }

  const manifest = readManifestMeta(ref.root)
  const manifestSha = manifest?.commit ?? null

  const [branch, dirty, entries, headMeta, changelog] = await Promise.all([
    currentBranch(ref.root),
    dirtyPaths(source, scopes, ref.root),
    probeEntries(source, scopes, ref.root),
    headVendorMeta(ref.root),
    probeChangelog(source, scopes, manifestSha),
  ])

  // Only a prune that would delete something can strand a dependency.
  const pruned = entries.flatMap((entry, index) => {
    return entry.scope === 'prune' && entry.tracked.length > 0
      ? [{ facts: source.entries[index]!, target: entry.target }]
      : []
  })

  return {
    ...ref,
    kind: 'repo',
    branch,
    dirty,
    entries,
    headVendorMeta: headMeta,
    readmeCurrent: readmeIsCurrent(ref.root, source.name),
    manifestPresent: manifest !== null,
    manifestSource: manifest?.source ?? null,
    changelog,
    pruneConflicts: await pruneConflicts(source.root, ref.root, pruned),
  }
}
