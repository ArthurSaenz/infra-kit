import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { z } from 'zod'

import { mirroredSha256 } from './hash'
import { matchesSkippedPath } from './skip-sets'
import { walkVendorTree } from './walk'

/** Filename of the integrity manifest inside a `vendor/` tree. */
export const MANIFEST_FILE = '.sync-manifest.json'

/**
 * Manifest schema version the CLI understands. A manifest with a HIGHER version
 * than this was written by a newer CLI and is treated as drift (fail-closed) —
 * see {@link hasUnknownSchema}. Legacy manifests carry no `schemaVersion` field
 * and read as compatible.
 */
export const CURRENT_SCHEMA_VERSION = 1

/**
 * `schemaVersion` is OPTIONAL with no default: legacy manifests written by
 * `writeVendorMeta` have no such field, and a required field would make
 * `vendor check` fail-closed on every existing manifest. Absent is read as
 * "compatible" (current). `writeManifest` always emits the current version.
 */
const manifestSchema = z.object({
  schemaVersion: z.number().optional(),
  source: z.string(),
  commit: z.string(),
  syncedAt: z.string(),
  fileCount: z.number(),
  files: z.record(z.string(), z.string()),
})

export type VendorManifest = z.infer<typeof manifestSchema>

export interface ManifestDiff {
  modified: string[]
  added: string[]
  removed: string[]
}

/**
 * Whether a manifest's `schemaVersion` is newer than this CLI supports. Absent
 * (legacy) reads as compatible; only a strictly-greater version is unknown.
 */
export const hasUnknownSchema = (manifest: VendorManifest): boolean => {
  return (manifest.schemaVersion ?? CURRENT_SCHEMA_VERSION) > CURRENT_SCHEMA_VERSION
}

/**
 * Hash every file into a `{ relativePath: sha256 }` map, sorted so the output
 * is stable. `paths` replaces the working-tree walk: `vendor sync` passes the
 * tracked set, because a walk would record ignored files a fresh clone never
 * has. A file that cannot be read (e.g. a dangling symlink) surfaces an
 * explicit error rather than crashing with a raw fs stack.
 */
export const buildFilesMap = (vendorRoot: string, paths?: readonly string[]): Record<string, string> => {
  const files: Record<string, string> = {}
  const relativePaths = paths ? [...new Set(paths)].sort() : walkVendorTree(vendorRoot)

  for (const rel of relativePaths) {
    try {
      files[rel] = mirroredSha256(path.join(vendorRoot, rel))
    } catch (cause) {
      const reason = cause instanceof Error ? cause.message : String(cause)

      throw new Error(`Cannot hash vendor file "${rel}" (broken symlink or unreadable file): ${reason}`)
    }
  }

  return files
}

/**
 * Read and validate the manifest at `<vendorRoot>/.sync-manifest.json`. Throws a
 * descriptive error if the file is missing or malformed.
 */
export const readManifest = (vendorRoot: string): VendorManifest => {
  const manifestPath = path.join(vendorRoot, MANIFEST_FILE)

  let raw: string

  try {
    raw = readFileSync(manifestPath, 'utf8')
  } catch {
    throw new Error(`Missing ${MANIFEST_FILE} at ${manifestPath}`)
  }

  const parsed = manifestSchema.safeParse(JSON.parse(raw))

  if (!parsed.success) {
    throw new Error(`Invalid ${MANIFEST_FILE} at ${manifestPath}: ${z.prettifyError(parsed.error)}`)
  }

  return parsed.data
}

/**
 * Build and write a fresh manifest for the current content of `vendorRoot`,
 * over `paths` (vendor-relative) when given, else over a working-tree walk.
 * Emits the CURRENT schema version, the supplied `source`/`commit`, an ISO
 * `syncedAt`, and the per-file checksum map. Returns the written manifest.
 *
 * The `files` map and field set (minus `schemaVersion`) match legacy
 * `writeVendorMeta`, so a regenerated manifest differs from a legacy one only by
 * the added `schemaVersion` and the `syncedAt` timestamp.
 */
export const writeManifest = (
  vendorRoot: string,
  meta: { source: string; commit: string },
  paths?: readonly string[],
): VendorManifest => {
  const files = buildFilesMap(vendorRoot, paths)

  const manifest: VendorManifest = {
    schemaVersion: CURRENT_SCHEMA_VERSION,
    source: meta.source,
    commit: meta.commit,
    syncedAt: new Date().toISOString(),
    fileCount: Object.keys(files).length,
    files,
  }

  writeFileSync(path.join(vendorRoot, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`)

  return manifest
}

/**
 * Compare the live `vendorRoot` tree against a manifest's recorded checksums.
 * Returns the modified / added (present, not in manifest) / removed (in
 * manifest, now missing) relative paths.
 *
 * Entries the current skip rules exclude are dropped from the manifest side
 * first: a manifest issued before a skip rule existed still records those
 * paths, and comparing them against a walk that no longer emits them would
 * report drift on files the rule says to ignore.
 */
export const compareToManifest = (vendorRoot: string, manifest: VendorManifest): ManifestDiff => {
  const expected = Object.fromEntries(
    Object.entries(manifest.files).filter(([rel]) => {
      return !matchesSkippedPath(rel)
    }),
  )

  const actualFiles = walkVendorTree(vendorRoot)

  const modified: string[] = []
  const added: string[] = []

  for (const rel of actualFiles) {
    if (!(rel in expected)) {
      added.push(rel)
      continue
    }

    if (mirroredSha256(path.join(vendorRoot, rel)) !== expected[rel]) {
      modified.push(rel)
    }
  }

  const actualSet = new Set(actualFiles)

  const removed = Object.keys(expected).filter((rel) => {
    return !actualSet.has(rel)
  })

  return { modified, added, removed }
}
