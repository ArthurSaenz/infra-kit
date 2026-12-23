import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { z } from 'zod'

import { agentMode, hasAgentMode } from 'src/lib/agent-mode'
import { assertNever } from 'src/lib/assert-never'
import { tryAutoMigrateLayer } from 'src/lib/config-migrations'
import { USER_CONFIG_DIR_NAME } from 'src/lib/constants'
import { StructuredRefusalError } from 'src/lib/errors/structured-refusal-error'
import { getMainRepoRoot, getProjectRoot } from 'src/lib/git-utils'
import { PROTECTED_CHILD_ENV_NAMES } from 'src/lib/mcp-proxy/protected-env'
import { hasNewerVersion } from 'src/lib/update-check/semver'

const INFRA_KIT_CONFIG_FILE = 'infra-kit.json'

// Re-exported for the existing consumers (the vendor factory-config loader, no import cycle — this
// module imports no `lib/vendor` code); the definition lives in `lib/constants` so zod-free entries
// can share it.
export { USER_CONFIG_DIR_NAME }
const USER_GLOBAL_CONFIG_FILE = 'infra-kit.json'
const USER_PROJECTS_DIR = 'projects'

// envManagement
const dopplerEnvManagementSchema = z.object({
  provider: z.literal('doppler'),
  config: z.object({
    name: z.string().min(1),
    // Environment → configs of OTHER Doppler environments its token may open. A branch config of the
    // environment itself needs no entry.
    independentConfigs: z.record(z.string().min(1), z.array(z.string().min(1))).optional(),
  }),
})

const envManagementSchema = z.discriminatedUnion('provider', [dopplerEnvManagementSchema])

// worktrees prompt defaults. `.strict()` like every other leaf: a non-strict object here let zod
// SILENTLY drop a misspelt key, turning "open in Orca" off with no message.
const worktreesConfigSchema = z
  .object({
    openInGithubDesktop: z.boolean().optional(),
    openInOrca: z.boolean().optional(),
  })
  .strict()

// `.strict()` for the same reason every leaf schema below is: this is the one config file humans
// hand-edit, and a non-strict top level silently swallows the typo that matters most. `worktree`
// (missing `s`) or `dev-proxy` would parse clean and turn the feature off with no message.
// GONE: `environments`. It answered three questions at once and was therefore wrong for two of them.
// Where can I deploy? → each workflow's own `workflow_dispatch` `environment.options`, which GitHub
// validates server-side (`lib/workflow-envs`). What can I authenticate to? → the token store
// (`lib/env-tokens`). Being a third, hand-maintained copy of both, it drifted from both: hulyo declared
// 6 envs while every hulyo workflow declared 8, and the client-side check turned that drift into a
// REFUSAL to deploy to `stage` and `prod`.
//
// Deleted outright rather than accepted-and-ignored: the key is removed from every repo in the same
// change, so nothing that is checked out on a current branch still carries it. Because this schema is
// `.strict()`, a config that DOES still carry it (an old release branch, an unmigrated worktree) is
// refused with `Unrecognized key: "environments"` — delete the key there too.
// protectedEnvs — may THIS project reach the delivery-shaped environments listed in
// `DEFAULT_PROTECTED_ENVS` (lib/workflow-envs/protected-envs)? The list stays in code; only the
// decision is per-project. "disallow" (the default) is today's behaviour: filtered from every deploy
// picker and refused. "allow" reaches them from a human's terminal and under `--agent` alike.
// "cli-only" reaches them from a terminal but not from an agent — under `--agent` (or a Claude Code
// shell) it behaves exactly as "disallow", because an agent's `--yes` re-run skips every interactive
// confirmation, so there is no human keystroke on that path.
//
// An ENUM rather than a boolean because the VALUE extends without touching the KEY, and a key rename
// here is expensive: `.strict()` turns the old name into a parse error on every checkout that still
// carries it, so retiring a key means a registry migration, not just a deletion. "cli-only" is that
// extension already spent.
//
// NEVER give this field a `.default()`. `infraKitOverrideConfigSchema` is `.partial()` of this object,
// and `.partial()` makes a key optional WITHOUT stripping a `ZodDefault` — so the default is still
// injected on absence. `loadLayer` parses EVERY layer through that schema and merges the results, and
// layer 3 always exists (auto-seeded `{}` on each command), so a default here would parse to
// `{ protectedEnvs: 'disallow' }` and shallow-merge OVER a layer-1 "allow", silently reverting the
// setting on every machine with no error anywhere. Verified on zod 4.4.3. The fallback is applied at
// the single read site instead — see `resolveProtectedEnvAccess`. No other field in this schema has a
// default, so nothing here demonstrates the trap: this comment is the only warning.
const protectedEnvsSchema = z.enum(['disallow', 'allow', 'cli-only'])

/**
 * A POSIX environment-variable name. Comma-free by construction, which is what keeps the derived
 *  `ik-mcp` argv unambiguous.
 */
const envVarName = z.string().regex(/^[A-Z_]\w*$/i, 'must be a POSIX environment-variable name')

/**
 * One stdio MCP server fronted by `ik-mcp`, the credential-agnostic proxy.
 *
 * `env` are the names the proxy reads from the `ik env-load` session file and injects inline; all of
 * them non-empty means "credentials present", and their ordered values are the respawn key. `unset`
 * names are forced empty in the child so a stale file-based credential can never outrank the inline
 * one. Everything else the env file holds is withheld from the child.
 */
// The proxy is for STATELESS servers: a credential change respawns the child and discards its
// memory. A browser-automation server would lose its open tabs on every `env-load`. Servers that
// take credentials only as flags, via OAuth, or from their own config file are out of scope.
const mcpProxySchema = z
  .object({
    command: z.string().min(1),
    args: z.array(z.string()).default([]),
    env: z.array(envVarName).min(1),
    unset: z.array(envVarName).default([]),
  })
  .strict()
  .superRefine((spec, ctx) => {
    for (const name of spec.env) {
      if (PROTECTED_CHILD_ENV_NAMES.has(name)) {
        ctx.addIssue({
          code: 'custom',
          path: ['env'],
          message: `"${name}" is process plumbing the proxy never strips or injects — it cannot be a credential name`,
        })
      }
    }
  })

/**
 * `mcp.<name>` → the proxy spec. The name is the `.mcp.json` key and the proxy's cache subdir.
 *
 * A name containing `infra-kit` is refused because `infra-kit` is the `.mcp.json` key the retired
 * server sat under, and `doctor` still reads that key as the leftover registration to delete
 * (`inspectLegacyMcpRegistration`) — a proxy filed there would be advised away. The whole substring is
 * held so no proxy name reads as a copy of that entry.
 */
const mcpProxiesSchema = z.record(
  z
    .string()
    .regex(/^[a-z][a-z0-9-]*$/, 'must be lowercase letters, digits and hyphens, starting with a letter')
    .refine(
      (name) => {
        return !name.includes('infra-kit')
      },
      {
        message:
          '"infra-kit" is reserved: it is the .mcp.json key of the retired infra-kit MCP server — pick another name',
      },
    ),
  mcpProxySchema,
)

/** A path inside the repository, resolved against its root on both the source and the target side. */
const repoRelativePathSchema = z
  .string()
  .min(1)
  .superRefine((value, ctx) => {
    if (value.startsWith('/') || value.startsWith('\\') || /^[a-z]:/i.test(value)) {
      ctx.addIssue({ code: 'custom', message: `"${value}" must be relative to the repository root` })

      return
    }

    const segments = value.split(/[/\\]/).filter((segment) => {
      return segment !== '' && segment !== '.'
    })

    if (segments.includes('..')) {
      ctx.addIssue({ code: 'custom', message: `"${value}" must not contain a ".." segment` })
    }

    // Copying or deleting inside `.git` would rewrite the target's object store and refs, not its files.
    if (segments[0] === '.git') {
      ctx.addIssue({ code: 'custom', message: `"${value}" must not be .git or a path inside it` })
    }

    // The sync rebases paths by string prefix and matches them against `git ls-files` output, which is always
    // canonical, so any other spelling of the same path silently mismatches.
    if (value.includes('\\')) {
      ctx.addIssue({ code: 'custom', message: `"${value}" must use "/" as the separator, not "\\"` })
    }

    const rawSegments = value.split('/')

    if (rawSegments.includes('')) {
      ctx.addIssue({ code: 'custom', message: `"${value}" must not have a trailing or doubled "/"` })
    }

    if (rawSegments.includes('.')) {
      ctx.addIssue({
        code: 'custom',
        message: `"${value}" must not contain a "." segment; write it from the repository root, e.g. "vendor/configs"`,
      })
    }
  })

const vendorModuleNameSchema = z
  .string()
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'must be kebab-case: a-z, 0-9 and inner "-"')

const vendorCopyEntrySchema = z
  .object({
    path: repoRelativePathSchema,
    target: repoRelativePathSchema.optional(),
    // Without a module the entry is core and reaches every target; with one, only targets that list it.
    module: vendorModuleNameSchema.optional(),
  })
  .strict()

/**
 * Marks this repo as the source that `ik vendor sync` copies from. No `.default()` anywhere inside
 * it, for the same reason as `protectedEnvs`: the always-present layer 3 would inject it.
 */
export const vendorSourceSchema = z
  .object({
    copy: z.array(vendorCopyEntrySchema).min(1),
    // Matched against each path segment on both sides of the diff, so a slash could never match.
    exclude: z.array(z.string().regex(/^[^/\\]+$/, 'must be a single path segment, without "/"')).optional(),
  })
  .strict()

/**
 * The `vendorSource` modules this repo takes on top of the core entries. Absent means every module, so a
 * target that never declared one keeps receiving the whole source set.
 */
export const vendorTargetSchema = z
  .object({
    modules: z.array(vendorModuleNameSchema),
  })
  .strict()

/**
 * The repo root's `audit --root` rules, over `ROOT_DEFAULT_RULES`. Same vocabulary as a package's
 * `infra-kit.config.ts`, so a rule reads the same at either level; each key replaces its baseline.
 */
const auditRulesSchema = z
  .object({
    requiredScripts: z.array(z.string().min(1)).optional(),
    requiredFiles: z.array(z.string().min(1)).optional(),
    turbo: z
      .object({
        requiredTasks: z.array(z.string().min(1)).optional(),
      })
      .strict()
      .optional(),
    /**
     * Workspace packages `audit --all` and `audit --fix --all` skip: repo-relative globs in the
     * `pnpm-workspace.yaml` dialect (`*` matches one segment). For packages another tool generates and
     * owns, which stay in the workspace for `pnpm install` but carry no scripts or guidance of their own.
     */
    exclude: z.array(z.string().min(1)).optional(),
  })
  .strict()

/**
 * The `<repo>` label of the dev alias (`<release>.<package>.<repo>.localhost`), in place of the main
 * checkout's directory name, to keep the host short. Taken verbatim, so it must already be a DNS label.
 */
const aliasRepoSchema = z
  .string()
  .regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/, 'must be a DNS label: a-z, 0-9 and inner "-", at most 63 characters')

/**
 * The environment `env-load` takes when none is named — the Doppler config name, verbatim. Meant for
 * the per-project override (`infra-kit config-set defaultEnv <name>`): each developer's personal
 * config differs, while the committed file can still carry a team-wide fallback such as `dev`. Not
 * checked against `env-list`, which is local and may be incomplete; a wrong name fails at the load.
 */
const defaultEnvSchema = z.string().min(1)

/**
 * Which branch releases and features are cut from: `dev` (an integration branch promoted to `main`
 * on delivery) or `main` (no integration branch). Absent means `dev`, applied by `resolveGitFlow`
 * — never a `.default()`, see `protectedEnvs`.
 */
const gitFlowSchema = z.enum(['dev', 'main'])

/** The `configVersion` this CLI can read; a layer-1 file declaring a higher one was written by a newer CLI. */
export const SUPPORTED_CONFIG_VERSION = 1

/**
 * Where the generated JSON Schema for `infra-kit.json` sits in the published `infra-kit` package. The
 * committed source is `schema/infra-kit.schema.json`; the build copies it into `dist/`, the only
 * directory the tarball carries.
 */
export const CONFIG_SCHEMA_FILE = 'dist/infra-kit.schema.json'

/**
 * The `$schema` URL stamped into a project's `infra-kit.json`: pinned to the CLI version that stamped it,
 * so an editor validates against the schema that CLI reads, not whatever `latest` has become.
 *
 * @example
 * configSchemaUrl('0.42.0') // => 'https://unpkg.com/infra-kit@0.42.0/dist/infra-kit.schema.json'
 */
export const configSchemaUrl = (version: string): string => {
  return `https://unpkg.com/infra-kit@${version}/${CONFIG_SCHEMA_FILE}`
}

/** The CLI version in a `$schema` infra-kit stamped, or null for any other URL. */
const stampedSchemaVersion = (schema: unknown): string | null => {
  if (typeof schema !== 'string') return null

  return /^https:\/\/unpkg\.com\/infra-kit@([^/]+)\//.exec(schema)?.[1] ?? null
}

/**
 * The `$schema` a stamp by CLI `version` leaves in a file that holds `current`: this CLI's URL, except
 * that a URL that is not ours (someone pointed it at a schema of their own) and one stamped by a newer
 * CLI (stamping it back would hand the editor an older schema than the file was written for) are kept.
 *
 * @example
 * resolveSchemaStamp(undefined, '0.42.0') // => 'https://unpkg.com/infra-kit@0.42.0/dist/infra-kit.schema.json'
 * resolveSchemaStamp('./my.schema.json', '0.42.0') // => './my.schema.json'
 */
export const resolveSchemaStamp = (current: unknown, version: string): unknown => {
  const stampedBy = stampedSchemaVersion(current)

  const keep =
    (current !== undefined && stampedBy === null) || (stampedBy !== null && hasNewerVersion(stampedBy, version))

  return keep ? current : configSchemaUrl(version)
}

export const infraKitConfigObject = z
  .object({
    // Editor-tooling pointer; no default (`.partial()` keeps a ZodDefault). Accepted in every layer.
    $schema: z.string().optional(),
    // Layer 1 only: `assertNoProjectLayerOnlyKeys` refuses it in the personal layers.
    configVersion: z.number().int().positive().optional(),
    envManagement: envManagementSchema,
    defaultEnv: defaultEnvSchema.optional(),
    worktrees: worktreesConfigSchema.optional(),
    protectedEnvs: protectedEnvsSchema.optional(),
    gitFlow: gitFlowSchema.optional(),
    mcp: mcpProxiesSchema.optional(),
    vendorSource: vendorSourceSchema.nullable().optional(),
    vendorTarget: vendorTargetSchema.optional(),
    audit: auditRulesSchema.optional(),
    aliasRepo: aliasRepoSchema.optional(),
    // Global layer only (`assertNoGlobalLayerOnlyKeys`); no default — `.partial()` keeps a ZodDefault.
    heavySlots: z.number().int().min(1).max(64).optional(),
  })
  .strict()

/**
 * The portless proxy's listen port. `443` — the implicit HTTPS port — because that is the ONLY port that
 * can serve a port-free `https://<release>.<packageName>.<repo>.localhost` URL, which is the whole point.
 *
 * It is privileged, so the daemon must already be running: `infra-kit dev` PROBES it and never elevates
 * (portless binds `:443` by re-execing through `sudo` with an inherited stdio, which a detached child can
 * never answer). One-time, out-of-band: a root `portless service install`, which `dev` and `doctor` print
 * for the user as an absolute-path command (portless is not on `PATH`; see `formatPortlessCommand`). There
 * is deliberately no unprivileged fallback — a fallback puts the port back in the URL.
 *
 * Not a constant of convenience: it is the single value that decides the scheme, and TLS on 443 is
 * portless's own default (our previous `--no-tls` was the deviation).
 */
export const DEFAULT_DEV_PROXY_PORT = 443

export const infraKitConfigSchema = infraKitConfigObject

export const infraKitOverrideConfigSchema = infraKitConfigObject.partial()

export type InfraKitConfig = z.infer<typeof infraKitConfigSchema>

/** This project's access to the delivery-shaped environments. Absent in config means `'disallow'`. */
export type ProtectedEnvsSetting = z.infer<typeof protectedEnvsSchema>

/** One `mcp.<name>` entry after parsing — defaults applied. */
export type McpProxySpec = z.infer<typeof mcpProxySchema>
export type McpProxies = z.infer<typeof mcpProxiesSchema>

export type VendorSourceConfig = z.infer<typeof vendorSourceSchema>

export type VendorTargetConfig = z.infer<typeof vendorTargetSchema>

/** The root `audit` block: `audit --root` rules layered over the root baseline. */
export type AuditRulesConfig = z.infer<typeof auditRulesSchema>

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

interface ConfigLayer {
  label: string
  path: string
  required: boolean
  /** The `~/.infra-kit/infra-kit.json` layer, the only one that may carry a machine-level key. */
  isGlobal?: boolean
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
 * Why `mcp` cannot live in this layer, and where the two things a developer might have wanted go
 * instead: the project file for a shared server, Claude Code's own local scope for a machine-only
 * override (which shadows the project entry by name and needs no infra-kit involvement).
 */
export const buildMcpLayerRejectionMessage = (layer: Omit<ConfigLayer, 'autoMigrate' | 'mtimeMs'>): string => {
  return [
    `"mcp" is not allowed in ${layer.label} (${layer.path}): it feeds the committed .mcp.json, so a per-machine copy would replace the project's servers for everyone.`,
    'Move the block to the project infra-kit.json and run `infra-kit setup`.',
    'For a machine-only override of one server (e.g. a local fork), use Claude Code directly:',
    '  claude mcp add --scope local <name> -- ik-mcp --name <name> --env <VAR> ... -- <command> <args>',
    '(local scope shadows the project entry by name; `claude mcp list` will show a same-name conflict warning, which is expected).',
  ].join('\n')
}

const buildVendorSourceLayerRejectionMessage = (layer: Omit<ConfigLayer, 'autoMigrate' | 'mtimeMs'>): string => {
  return [
    `"vendorSource" is not allowed in ${layer.label} (${layer.path}): only the committed project file may mark a repository as the \`vendor sync\` source. In the machine-wide file it would make every repository on this machine a source; in a per-project override it would make this machine disagree with every other clone.`,
    "Move the block to the source repository's own infra-kit.json and commit it there.",
  ].join('\n')
}

const buildVendorTargetLayerRejectionMessage = (layer: Omit<ConfigLayer, 'autoMigrate' | 'mtimeMs'>): string => {
  return [
    `"vendorTarget" is not allowed in ${layer.label} (${layer.path}): \`vendor sync\` reads it from the target repository's committed infra-kit.json only, so a per-machine copy would never be seen and would only make this clone disagree with the others.`,
    "Move the block to the target repository's own infra-kit.json and commit it there.",
  ].join('\n')
}

const buildAuditLayerRejectionMessage = (layer: Omit<ConfigLayer, 'autoMigrate' | 'mtimeMs'>): string => {
  return [
    `"audit" is not allowed in ${layer.label} (${layer.path}): the root audit gates CI, so a per-machine copy would make this machine pass or fail a different check list than CI.`,
    'Move the block to the project infra-kit.json and commit it there.',
  ].join('\n')
}

const buildConfigVersionLayerRejectionMessage = (layer: Omit<ConfigLayer, 'autoMigrate' | 'mtimeMs'>): string => {
  return (
    `"configVersion" is not allowed in ${layer.label} (${layer.path}): it versions the committed project file's shape, so a per-machine copy would describe nothing. ` +
    `Remove it from this file.`
  )
}

const buildAliasRepoLayerRejectionMessage = (layer: Omit<ConfigLayer, 'autoMigrate' | 'mtimeMs'>): string => {
  return [
    `"aliasRepo" is not allowed in ${layer.label} (${layer.path}): the vite and Playwright helpers read it from the project infra-kit.json only, so a per-machine copy would register a dev host they never aim at.`,
    'Move it to the project infra-kit.json and commit it there.',
  ].join('\n')
}

const buildGitFlowLayerRejectionMessage = (layer: Omit<ConfigLayer, 'autoMigrate' | 'mtimeMs'>): string => {
  return [
    `"gitFlow" is not allowed in ${layer.label} (${layer.path}): it decides which branch every teammate's releases are cut from and delivered through, so a per-machine copy would ship this clone's releases down a different branch than everyone else's.`,
    'Move it to the project infra-kit.json and commit it there.',
  ].join('\n')
}

const buildHeavySlotsLayerRejectionMessage = (layer: Omit<ConfigLayer, 'autoMigrate' | 'mtimeMs'>): string => {
  return [
    `"heavySlots" is not allowed in ${layer.label} (${layer.path}): it counts the heavy jobs one machine runs at once, so a repository or per-project copy would size every clone's slots to one machine's cores.`,
    'Set it in ~/.infra-kit/infra-kit.json: run `ik config-set heavySlots <n> --global`.',
  ].join('\n')
}

type LayerRejectionMessageBuilder = (layer: Omit<ConfigLayer, 'autoMigrate' | 'mtimeMs'>) => string

/**
 * Keys only the committed project layer may carry: each one must read the same on every clone.
 *
 * `mcp` feeds the committed `.mcp.json`, and the shallow layer merge would let a per-machine block
 * replace the project's wholesale and then be derived into the shared file. `vendorSource` decides
 * which repo is the sync source, `vendorTarget` what a target takes from it. `audit` is what CI
 * enforces at the root. `aliasRepo` names the dev host, which the helpers read from the project file
 * alone. `gitFlow` decides the branches every teammate's releases travel.
 */
const PROJECT_LAYER_ONLY_KEYS: Readonly<Record<string, LayerRejectionMessageBuilder>> = {
  aliasRepo: buildAliasRepoLayerRejectionMessage,
  configVersion: buildConfigVersionLayerRejectionMessage,
  gitFlow: buildGitFlowLayerRejectionMessage,
  mcp: buildMcpLayerRejectionMessage,
  vendorSource: buildVendorSourceLayerRejectionMessage,
  vendorTarget: buildVendorTargetLayerRejectionMessage,
  audit: buildAuditLayerRejectionMessage,
}

/** Keys only the user-global layer may carry: they describe this machine, not the project. */
const GLOBAL_LAYER_ONLY_KEYS: Readonly<Record<string, LayerRejectionMessageBuilder>> = {
  heavySlots: buildHeavySlotsLayerRejectionMessage,
}

// Nothing ran, so exit 2 and a payload an agent can act on: the file is newer than this CLI.
const assertConfigVersionSupported = (layer1: Record<string, unknown>, filePath: string): void => {
  const { configVersion } = layer1

  if (typeof configVersion !== 'number' || configVersion <= SUPPORTED_CONFIG_VERSION) return

  throw new StructuredRefusalError(
    {
      status: 'refused',
      reason: 'config-version-unsupported',
      configVersion,
      supportedConfigVersion: SUPPORTED_CONFIG_VERSION,
      agentMode: agentMode.source,
    },
    2,
    {
      operation: 'load infra-kit.json',
      // `@latest` is not enough: pnpm serves a stale cached tag, so name the published version.
      remediation:
        'update the infra-kit CLI: `pnpm add -g infra-kit@<version>` with the version `pnpm view infra-kit version` prints, then re-run',
      stderrExcerpt: `${filePath} declares configVersion ${configVersion}; this CLI reads up to ${SUPPORTED_CONFIG_VERSION}`,
    },
  )
}

// Refused loudly rather than silently ignored: each key's message says why a per-machine copy is
// wrong and where the block belongs instead.
const assertNoProjectLayerOnlyKeys = (
  layer: Omit<ConfigLayer, 'autoMigrate' | 'mtimeMs'>,
  parsedRaw: Record<string, unknown>,
): void => {
  for (const [key, buildMessage] of Object.entries(PROJECT_LAYER_ONLY_KEYS)) {
    if (key in parsedRaw) {
      throw new Error(buildMessage(layer))
    }
  }
}

const assertNoGlobalLayerOnlyKeys = (
  layer: Omit<ConfigLayer, 'autoMigrate' | 'mtimeMs'>,
  parsedRaw: Record<string, unknown>,
): void => {
  for (const [key, buildMessage] of Object.entries(GLOBAL_LAYER_ONLY_KEYS)) {
    if (key in parsedRaw) {
      throw new Error(buildMessage(layer))
    }
  }
}

const assertNoMisplacedKeys = (
  layer: Omit<ConfigLayer, 'autoMigrate' | 'mtimeMs'>,
  parsedRaw: Record<string, unknown>,
): void => {
  if (!layer.required) assertNoProjectLayerOnlyKeys(layer, parsedRaw)
  if (!layer.isGlobal) assertNoGlobalLayerOnlyKeys(layer, parsedRaw)
}

/**
 * Heavy-job slots for this machine: `heavySlots` when set, else a quarter of the cores (at least 1, at most 64 like the schema).
 *
 * @example
 * resolveHeavySlots({}, 10) // => 2
 * resolveHeavySlots({ heavySlots: 6 }, 10) // => 6
 * resolveHeavySlots({}, 2) // => 1
 */
export const resolveHeavySlots = (config: { heavySlots?: number }, cpuCount: number): number => {
  return config.heavySlots ?? Math.min(64, Math.max(1, Math.floor(cpuCount / 4)))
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

/**
 * The REVOKE-first refusal for a service token found in an `infra-kit.json`. Ordered by urgency: the
 * credential is already exposed, so revoking it beats editing the file. Tokens live in a SIBLING
 * `tokens.json` (0600) that this loader never reads — see `lib/env-tokens`.
 *
 * @example
 * buildEnvTokensRejectionMessage({ label: 'infra-kit.json', path: '/r/infra-kit.json', required: true })
 * // => 'Refusing to load infra-kit.json — `envTokens` is not a config key. …'
 */
const buildEnvTokensRejectionMessage = (layer: Omit<ConfigLayer, 'autoMigrate' | 'mtimeMs'>): string => {
  return [
    `Refusing to load ${layer.label} — \`envTokens\` is not a config key.`,
    'A service token in a config file can be committed, backed up by your editor, or shared.',
    '  1. REVOKE the token in Doppler now — treat it as compromised.',
    `  2. Remove the \`envTokens\` key from ${layer.path}.`,
    '  3. Re-add it privately: `infra-kit env-token-set <env>`',
    '     (it is written to ~/.infra-kit/projects/<repo>/tokens.json, mode 0600, never to the repo).',
  ].join('\n')
}
