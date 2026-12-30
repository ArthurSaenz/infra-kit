import { z } from 'zod'

import { PROTECTED_CHILD_ENV_NAMES } from 'src/lib/constants'
import { hasNewerVersion } from 'src/lib/semver'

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
