import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { z } from 'zod'

import { getMainRepoRoot, getProjectRoot } from 'src/integrations/git'
import { hasAgentMode } from 'src/lib/agent-mode'
import { assertNever } from 'src/lib/assert-never'
import { tryAutoMigrateLayer } from 'src/lib/config-migrations'
import { USER_CONFIG_DIR_NAME } from 'src/lib/constants'

import { infraKitConfigSchema, infraKitOverrideConfigSchema } from './config-schema'
import type { InfraKitConfig } from './config-schema'
import { assertConfigVersionSupported, assertNoMisplacedKeys, buildEnvTokensRejectionMessage } from './layer-rules'
import type { LayerSource } from './layer-rules'

const INFRA_KIT_CONFIG_FILE = 'infra-kit.json'

// Re-exported for the existing consumers (the vendor factory-config loader, no import cycle — this
// module imports no `lib/vendor` code); the definition lives in `lib/constants` so zod-free entries
// can share it.
export { USER_CONFIG_DIR_NAME }

const USER_GLOBAL_CONFIG_FILE = 'infra-kit.json'
const USER_PROJECTS_DIR = 'projects'

export interface InfraKitConfigPaths {
  /** Committed project config (required). */
  main: string
  /** User-scope global overrides applied to every project. */
  userGlobal: string
  /** User-scope per-project overrides — `<userProjectsDir>/<projectName>/infra-kit.json`. */
  userProject: string
  /** Repo basename (`path.basename(projectRoot)`) used to namespace the user-project file. */
  projectName: string
}

interface CacheEntry {
  /**
   * `cwd + homedir` — see {@link pathsCacheKey}. Required alongside `mtimes`: mtimes alone can
   * collide across two different repo roots (or two homedirs), which would serve one repo's config
   * to a request for another inside one process (a test suite, a `dev` session re-reading config).
   */
  key: string
  mtimes: Record<keyof Omit<InfraKitConfigPaths, 'projectName'>, number | null>
  value: InfraKitConfig
}

let cached: CacheEntry | null = null

interface PathsCacheEntry {
  key: string
  value: InfraKitConfigPaths
}

/**
 * Memo slot for {@link getInfraKitConfigPaths}. SINGLE-ENTRY, not a `Map`: the resolver's only
 * inputs are `process.cwd()` and `os.homedir()`, and production never mutates either (there is zero
 * `process.chdir` outside tests), so one key covers the whole process lifetime. A `Map` would buy
 * nothing there and could hand a chdir'ing test file a stale sibling entry; a single slot that
 * recomputes on key mismatch is strictly safer and identically fast.
 */
let cachedPaths: PathsCacheEntry | null = null

/**
 * Cache key for {@link cachedPaths}. `homedir` is load-bearing, not decoration: the resolver reads
 * it directly, and a dozen test files swap it for a fresh `mkdtemp` home WITHOUT chdir'ing — a
 * cwd-only key would hand test B test A's already-deleted temp home.
 *
 * @example
 * pathsCacheKey() // => '/Users/arthur/projects/api /Users/arthur'
 */
const pathsCacheKey = (): string => {
  return `${process.cwd()} ${os.homedir()}`
}

/**
 * `~/.infra-kit` — read `os.homedir()` on every call rather than at module load, because the tests
 * swap the homedir per case and a memoized value would leak one test's temp home into the next.
 *
 * @example
 * resolveUserConfigDir() // => '/Users/arthur/.infra-kit'
 */
const resolveUserConfigDir = (): string => {
  return path.join(os.homedir(), USER_CONFIG_DIR_NAME)
}

/**
 * The user-global config layer, `~/.infra-kit/infra-kit.json`, without going through
 * {@link getInfraKitConfigPaths}. That resolver spawns `git rev-parse` and REJECTS outside a repo,
 * but this file is the one merge layer that exists independent of any project — the setup
 * migrations address it from wherever `infra-kit setup` was run.
 *
 * @example
 * resolveUserGlobalConfigPath() // => '/Users/arthur/.infra-kit/infra-kit.json'
 */
export const resolveUserGlobalConfigPath = (): string => {
  return path.join(resolveUserConfigDir(), USER_GLOBAL_CONFIG_FILE)
}

/**
 * Resolve every file path that participates in the config merge chain. Always
 * returns paths even for files that don't yet exist, so callers can use them
 * for "where would my override go?" prompts.
 *
 * Memoized on `cwd + homedir` (see {@link cachedPaths}) because the two `git rev-parse` spawns below
 * run BEFORE the mtime cache in `getInfraKitConfig`, so without this every call paid for both. The
 * memo is populated on success only — `getProjectRoot` rejects outside a git repo and callers depend
 * on that rejection, so a cached rejection would be a stateful negative path. Cleared by
 * {@link resetInfraKitConfigCache}.
 *
 * Safe to memoize: this is a pure path resolver (inputs = cwd + homedir; it returns paths, never
 * file contents), so filesystem mutation cannot invalidate it.
 *
 * @example
 * const paths = await getInfraKitConfigPaths()
 * // {
 * //   main:        '/Users/arthur/projects/api/infra-kit.json',
 * //   userGlobal:  '/Users/arthur/.infra-kit/infra-kit.json',
 * //   userProject: '/Users/arthur/.infra-kit/projects/api/infra-kit.json',
 * //   projectName: 'api',
 * // }
 */
export const getInfraKitConfigPaths = async (): Promise<InfraKitConfigPaths> => {
  const key = pathsCacheKey()

  if (cachedPaths && cachedPaths.key === key) {
    return cachedPaths.value
  }

  const projectRoot = await getProjectRoot()
  // Namespace the per-project override on the MAIN repo root, not `projectRoot`.
  // Inside a linked worktree `projectRoot` is the worktree's own path, so its
  // basename is the worktree's leaf dir (e.g. `feature-x`), which would key the
  // override to a different, per-worktree file. `getMainRepoRoot` resolves the
  // shared git common dir so every worktree of a repo converges on one key. The
  // second `git rev-parse` this costs is fine — the merged config is mtime-cached.
  const mainRepoRoot = await getMainRepoRoot(projectRoot)
  const projectName = path.basename(mainRepoRoot)

  const value: InfraKitConfigPaths = {
    main: path.join(projectRoot, INFRA_KIT_CONFIG_FILE),
    userGlobal: resolveUserGlobalConfigPath(),
    userProject: path.join(resolveUserConfigDir(), USER_PROJECTS_DIR, projectName, INFRA_KIT_CONFIG_FILE),
    projectName,
  }

  // Populate only after both git calls RESOLVED — never cache a rejection.
  cachedPaths = { key, value }

  return value
}

/**
 * Read and validate `infra-kit.json`, with optional override layers shallow-merged
 * on top in this order (later wins):
 *   1. project `infra-kit.json`                            — committed source of truth
 *   2. `~/.infra-kit/infra-kit.json`                       — user-global defaults
 *   3. `~/.infra-kit/projects/<repo-name>/infra-kit.json`  — user-scope per-project overrides
 *
 * Top-level keys (entire capability sections like `worktrees`, `envManagement`)
 * replace wholesale. Results are cached per file mtimes, so repeated reads in one
 * process are free and an edit is still picked up on the next call.
 *
 * @example
 * // infra-kit.json:           { "envManagement": { "provider": "doppler", "config": { "name": "p" } } }
 * // ~/.infra-kit/infra-kit.json: { "worktrees": { "openInOrca": true } }
 * const cfg = await getInfraKitConfig()
 * // => { envManagement: {...}, worktrees: { openInOrca: true } }
 * @example
 * // A reader whose stderr nobody watches: a retired key must fail as it does today, never be rewritten.
 * await getInfraKitConfig({ autoMigrate: 'off' })
 */
export const getInfraKitConfig = async (options: GetInfraKitConfigOptions = {}): Promise<InfraKitConfig> => {
  const autoMigrate = options.autoMigrate ?? 'write'
  const key = pathsCacheKey()
  const paths = await getInfraKitConfigPaths()

  let mainStat: Awaited<ReturnType<typeof fs.stat>>

  try {
    mainStat = await fs.stat(paths.main)
  } catch {
    cached = null

    // Bridge the YAML→JSON cutover: if a legacy infra-kit.yml is sitting where
    // the JSON config should be, point the user at the one-shot migration.
    const legacyYmlPath = paths.main.replace(/\.json$/, '.yml')

    if (await statIfExists(legacyYmlPath)) {
      throw new Error(
        `infra-kit.json not found at ${paths.main}. A legacy infra-kit.yml exists — run \`infra-kit setup --skip-tools\` to convert it.`,
      )
    }

    throw new Error(
      hasAgentMode()
        ? `infra-kit.json not found at ${paths.main} — the working directory is not an infra-kit project. Run infra-kit from inside an infra-kit project repo, or pass \`-C <dir>\` naming one.`
        : `infra-kit.json not found at ${paths.main} — this git repo is not an infra-kit project. Run \`infra-kit setup --skip-tools\` here to create it, cd into an infra-kit project repo, or check out a branch that has infra-kit.json.`,
    )
  }

  const [userGlobalStat, userProjectStat] = await Promise.all([
    statIfExists(paths.userGlobal),
    statIfExists(paths.userProject),
  ])

  const mtimes = {
    main: Number(mainStat.mtimeMs),
    userGlobal: userGlobalStat ? Number(userGlobalStat.mtimeMs) : null,
    userProject: userProjectStat ? Number(userProjectStat.mtimeMs) : null,
  }

  if (cached && cached.key === key && shallowEqual(cached.mtimes, mtimes)) {
    return cached.value
  }

  const layers: ConfigLayer[] = [
    { label: 'infra-kit.json', path: paths.main, required: true, autoMigrate, mtimeMs: mtimes.main },
    {
      label: '~/.infra-kit/infra-kit.json',
      path: paths.userGlobal,
      required: false,
      isGlobal: true,
      autoMigrate,
      mtimeMs: mtimes.userGlobal,
    },
    {
      label: `~/.infra-kit/projects/${paths.projectName}/infra-kit.json`,
      path: paths.userProject,
      required: false,
      autoMigrate,
      mtimeMs: mtimes.userProject,
    },
  ]

  let merged: Record<string, unknown> = {}

  for (const layer of layers) {
    const data = await loadLayer(layer)

    if (data === null) continue

    merged = { ...merged, ...data }
  }

  const finalResult = infraKitConfigSchema.safeParse(merged)

  if (!finalResult.success) {
    throw new Error(`Invalid merged infra-kit config: ${z.prettifyError(finalResult.error)}`)
  }

  // No reset after an auto-migration: `mtimes` were stat'ed before `loadLayer` rewrote the file, so
  // this entry's fingerprint is already stale and the next read is exactly one guaranteed miss.
  cached = { key, mtimes, value: finalResult.data }

  return finalResult.data
}

/**
 * Drop ONLY the merged-config cache ({@link cached}), keeping the path memo ({@link cachedPaths})
 * intact. For writers of a merge layer — the config bootstrap, which creates the layer-3
 * `~/.infra-kit/projects/<repo>/infra-kit.json`.
 *
 * WHY this exists separately from {@link resetInfraKitConfigCache}: writing the layer-3 file changes
 * the MERGE RESULT (a stale merged config would miss the new layer) but it cannot change the
 * RESOLVED PATHS — those are a pure function of `cwd + homedir`, and creating a file mutates
 * neither. Blowing away the path memo there would just make the very run that creates the file
 * re-spawn both `git rev-parse` processes for nothing: 4 spawns instead of 2.
 *
 * @example
 * await fs.writeFile(paths.userProject, '{}\n', 'utf-8')
 * resetMergedConfigCache()
 * await getInfraKitConfig()      // sees the new layer-3 layer
 * await getInfraKitConfigPaths() // still served from the memo — zero extra git spawns
 */
export const resetMergedConfigCache = (): void => {
  cached = null
}

/**
 * For tests — drops BOTH in-memory caches: the mtime-fingerprinted merged config and the
 * `cwd + homedir`-keyed path memo ({@link cachedPaths}). The next read re-spawns `git rev-parse`
 * and re-hits disk. Production writers want the narrower {@link resetMergedConfigCache}.
 *
 * @example
 * resetInfraKitConfigCache()
 * await getInfraKitConfig() // re-resolves paths and re-reads files even if mtimes look unchanged
 */
export const resetInfraKitConfigCache = (): void => {
  cached = null
  cachedPaths = null
}

/**
 * `fs.stat` that returns `null` instead of throwing on ENOENT. Used so the
 * resolver can probe optional files in the merge chain without try/catch noise.
 *
 * @example
 * const stat = await statIfExists('/does/not/exist') // => null
 */
const statIfExists = async (filePath: string): Promise<Awaited<ReturnType<typeof fs.stat>> | null> => {
  try {
    return await fs.stat(filePath)
  } catch {
    return null
  }
}

/**
 * `fs.readFile` that returns `null` instead of throwing on ENOENT.
 *
 * @example
 * const raw = await readIfExists('/missing.json') // => null
 * const raw = await readIfExists('/exists.json')  // => '{ "environments": ["dev"] }\n'
 */
const readIfExists = async (filePath: string): Promise<string | null> => {
  try {
    return await fs.readFile(filePath, 'utf-8')
  } catch {
    return null
  }
}

/**
 * Reference-equality comparison of every key in two flat records. Used to
 * cheaply detect whether the cached mtime fingerprint still matches.
 *
 * @example
 * shallowEqual({ a: 1, b: 2 }, { a: 1, b: 2 }) // => true
 * shallowEqual({ a: 1 },       { a: 1, b: 2 }) // => false
 * shallowEqual({ a: 1 },       { a: 2 })       // => false
 */
const shallowEqual = <T extends Record<string, unknown>>(a: T, b: T): boolean => {
  const keys = Object.keys(a)

  if (keys.length !== Object.keys(b).length) return false

  return keys.every((k) => {
    return a[k] === b[k]
  })
}

export interface GetInfraKitConfigOptions {
  /**
   * 'write' (default): a layer the strict schema refuses may be migrated and rewritten on disk.
   * 'off': never write — throw today's strict error. For callers whose stderr nobody reads.
   */
  autoMigrate?: 'write' | 'off'
}

interface ConfigLayer extends LayerSource {
  autoMigrate: 'write' | 'off'
  /**
   * The mtime stat'ed BEFORE the layer is read. A migration that rewrites the file compares against
   * it so a concurrent editor's save between read and write is never clobbered; `null` when the
   * optional layer did not exist at stat time.
   */
  mtimeMs: number | null
}

/**
 * The CI wording for a required layer the strict schema refused: the checkout is ephemeral, so the
 * fix has to land on the branch rather than on this machine.
 *
 * @example
 * withSetupHint(new Error('Invalid infra-kit.json at /r/infra-kit.json: Unrecognized key: "environments"')).message
 * // => 'Invalid infra-kit.json at /r/infra-kit.json: Unrecognized key: "environments"\nA retired key on this branch — run `infra-kit setup --skip-tools` in this checkout and commit infra-kit.json.'
 */
export const withSetupHint = (error: Error): Error => {
  return new Error(
    `${error.message}\nA retired key on this branch — run \`infra-kit setup --skip-tools\` in this checkout and commit infra-kit.json.`,
  )
}

/**
 * Read a single layer of the merge chain: parse the JSON if the file exists
 * and validate it against the override schema. Returns `null` if an optional
 * layer is missing; throws if the layer is required, malformed, or invalid.
 * An empty/whitespace-only file is treated as `{}` (JSON.parse would throw).
 *
 * A strict-schema refusal is retried once through {@link tryAutoMigrateLayer}
 * (retired keys deleted and the file rewritten) before the error is thrown.
 *
 * @example
 * await loadLayer({ label: '~/.infra-kit/infra-kit.json', path: '/missing.json', required: false, autoMigrate: 'write', mtimeMs: null })
 * // => null
 * @example
 * // /home/me/.infra-kit/infra-kit.json: '{ "worktrees": { "openInOrca": true } }'
 * await loadLayer({ label: '~/.infra-kit/infra-kit.json', path: '/home/me/.infra-kit/infra-kit.json', required: false, autoMigrate: 'write', mtimeMs: 1700000000000 })
 * // => { worktrees: { openInOrca: true } }
 */
const loadLayer = async (layer: ConfigLayer): Promise<Record<string, unknown> | null> => {
  const raw = await readIfExists(layer.path)

  if (raw === null) {
    if (layer.required) {
      throw new Error(`${layer.label} not found at ${layer.path}`)
    }

    return null
  }

  let parsedRaw: unknown

  try {
    parsedRaw = raw.trim() === '' ? {} : JSON.parse(raw)
  } catch (err) {
    throw new Error(`Invalid JSON in ${layer.label} at ${layer.path}: ${(err as Error).message}`)
  }

  // `envTokens` is ALREADY rejected below — the override schema keeps `.strict()`, so it lands as a
  // generic `unrecognized_keys` issue. That generic message is wrong for this one key: the user has
  // pasted a live Doppler service token into a file that may be committed, backed up by their editor,
  // or opened by `config edit`. The first instruction has to be REVOKE, not "fix your config". Narrow
  // by construction — every other unknown key keeps the generic error.
  if (hasRecordShape(parsedRaw) && 'envTokens' in parsedRaw) {
    throw new Error(buildEnvTokensRejectionMessage(layer))
  }

  if (hasRecordShape(parsedRaw)) {
    assertNoMisplacedKeys(layer, parsedRaw)
  }

  // Before the strict parse: a file from a newer CLI usually carries keys this one does not know, and
  // the strict error (or an auto-migrate rewrite of a newer file) would hide the real cause.
  if (layer.required && hasRecordShape(parsedRaw)) {
    assertConfigVersionSupported(parsedRaw, layer.path)
  }

  const result = infraKitOverrideConfigSchema.safeParse(parsedRaw)

  if (result.success) {
    return result.data as Record<string, unknown>
  }

  const originalError = new Error(`Invalid ${layer.label} at ${layer.path}: ${z.prettifyError(result.error)}`)

  // The retry needs an object to migrate and the pre-read mtime as the stale-write baseline. A
  // `null` mtime here means the file did not exist when `getInfraKitConfig` stat'ed it and appeared
  // before the read above — with no baseline the rewrite could clobber whoever just created it, so
  // that race keeps the strict error.
  if (!hasRecordShape(parsedRaw) || layer.mtimeMs === null) {
    throw originalError
  }

  const outcome = await tryAutoMigrateLayer({ ...layer, mtimeMs: layer.mtimeMs }, parsedRaw, raw, {
    schema: infraKitOverrideConfigSchema,
  })

  switch (outcome.kind) {
    case 'migrated':
      return outcome.data
    case 'ci-gated':
      throw withSetupHint(originalError)
    case 'not-applicable':
      throw originalError
    default:
      return assertNever(outcome)
  }
}

/**
 * Narrow parsed JSON to a plain object so a key probe is safe (JSON's top level may be an array, a
 * string, or `null`).
 *
 * @example
 * isRecord({ envTokens: {} }) // => true
 * isRecord(['envTokens'])     // => false
 * isRecord(null)              // => false
 */
const hasRecordShape = (value: unknown): value is Record<string, unknown> => {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
