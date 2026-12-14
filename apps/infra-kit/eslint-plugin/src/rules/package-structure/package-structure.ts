import type { BackendRuntime } from '@slip-stream-kit/config/package-type'
import { detectBackendRuntime } from '@slip-stream-kit/config/package-type'
import type { Rule } from 'eslint'
import fs from 'node:fs'

import { dirsUnderSrc, findPackageRoot } from '../../utils/package-root'
import { resolvePackageType } from '../../utils/package-type-reader'
import { matchesAnyGlob } from '../../utils/path-match'

// Declared locally rather than imported: this type reaches the plugin's public `dist/index.d.ts`,
// and a `@slip-stream-kit/config` specifier there would make every consumer's tsc resolve a package
// the plugin does not ship. A unit test binds the members to the config package's PACKAGE_TYPES.
export const PACKAGE_TYPE_VALUES = ['frontend', 'backend', 'lib', 'e2e', 'mobile'] as const

export type PackageType = (typeof PACKAGE_TYPE_VALUES)[number]

export interface LayerEntry {
  /** First-level directories allowed under `src/`. */
  layers: string[]
  /**
   * Allowed directories one level further down, keyed by where they sit: `features/*` means "inside
   * every folder of `features/`" (each folder is a unit of any name), `services` means "directly
   * inside `services/`". A layer without a key is not inspected below its first level.
   */
  segments?: Record<string, string[]>
  /** Layers that must exist as directories under `src/`; each must also be in `layers`. */
  required?: string[]
  /** Skill or doc that owns this layout, appended to the message. `''` or absent → no "See …" sentence. */
  skill?: string
}

export interface Options extends Partial<Record<PackageType, LayerEntry>> {
  /** Globs; the rule is skipped for matching files. */
  ignore?: string[]
}

/**
 * Built-in entries per package type. A present option key replaces the whole entry (layers,
 * segments AND skill) — the same absent→default / set→replace semantics as every other option in
 * the plugin. `mobile` and `lib` have no entry until their layouts settle, so they are silent.
 */
export const DEFAULT_ENTRIES: Partial<Record<PackageType, LayerEntry>> = {
  frontend: {
    // `__tests__` holds the tests of files that sit directly in `src/` (see `test-location`).
    layers: ['app', 'features', 'lib', 'components', 'pages', 'routes', '__tests__'],
    segments: {
      'features/*': ['containers', 'components', 'services', '__stories__', '__tests__'],
    },
    skill: '/infra-kit:fe-architect',
  },
  backend: {
    layers: ['controllers_lambda', 'controllers_server', 'services', 'lib', 'config', '__tests__'],
    segments: {
      'services/*': ['__tests__', 'lib'],
    },
    // No `required` here: which controller layer a backend must have follows its runtime files.
    skill: '/infra-kit:be-architect',
  },
  e2e: {
    layers: ['tests', 'visual', 'setup', 'pages', 'config', 'lib', 'components', 'mocks', 'fixtures'],
    // A domain folder's root holds only specs; its support files always sit in one of these.
    segments: {
      'tests/*': ['pages', 'fixtures', 'mocks', 'data', 'lib'],
      'visual/*': ['pages', 'fixtures', 'mocks', 'data', 'lib'],
    },
    skill: '/infra-kit:e2e-architect',
  },
}

/**
 * Controller layers a backend package must have, by the runtime its files declare (see
 * `detectBackendRuntime`). `controllers_server` stays an allowed layer for an event-only package.
 */
const REQUIRED_BY_RUNTIME: Record<BackendRuntime, string[]> = {
  event: ['controllers_lambda'],
  web: ['controllers_server'],
  mixed: ['controllers_lambda', 'controllers_server'],
}

export const resolveEntry = (type: PackageType, options: Options): LayerEntry | undefined => {
  return options[type] ?? DEFAULT_ENTRIES[type]
}

const UNIT_KEY_SUFFIX = '/*'

/**
 * A `segments` key that names a layer outside `layers` can never match a file, so it is a typo in
 * the consumer's config rather than a policy — surfaced as a config error, not silently ignored.
 */
const assertSegmentKeysNameLayers = (type: PackageType, entry: LayerEntry): void => {
  for (const key of Object.keys(entry.segments ?? {})) {
    const layer = key.endsWith(UNIT_KEY_SUFFIX) ? key.slice(0, -UNIT_KEY_SUFFIX.length) : key

    if (!entry.layers.includes(layer)) {
      throw new Error(
        `@wl/package-structure: \`${type}.segments\` key "${key}" names a layer that is not in \`${type}.layers\` (${entry.layers.join(', ')}).`,
      )
    }
  }
}

const assertRequiredNameLayers = (type: PackageType, entry: LayerEntry): void => {
  for (const name of entry.required ?? []) {
    if (!entry.layers.includes(name)) {
      throw new Error(
        `@wl/package-structure: \`${type}.required\` names "${name}", which is not in \`${type}.layers\` (${entry.layers.join(', ')}).`,
      )
    }
  }
}

const LAYER_ENTRY_SCHEMA = {
  type: 'object',
  properties: {
    layers: {
      type: 'array',
      items: { type: 'string', minLength: 1 },
      uniqueItems: true,
      description: 'First-level directories allowed under `src/`.',
    },
    segments: {
      type: 'object',
      propertyNames: { pattern: '^[^/]+(/\\*)?$' },
      additionalProperties: {
        type: 'array',
        items: { type: 'string', minLength: 1 },
        uniqueItems: true,
      },
      description:
        'Allowed directories one level down, keyed by `<layer>` (directly inside it) or `<layer>/*` (inside each of its folders).',
    },
    required: {
      type: 'array',
      items: { type: 'string', minLength: 1, pattern: '^[^/]+$' },
      uniqueItems: true,
      description: 'Layers that must exist as directories under `src/`.',
    },
    skill: {
      type: 'string',
      description: 'Skill or doc that owns this layout, appended to the message; `""` drops the sentence.',
    },
  },
  required: ['layers'],
  additionalProperties: false,
} as const

interface LayoutViolation {
  messageId: 'unknownLayer' | 'unknownSegment'
  /** The offending directory name. */
  name: string
  /** Where it sits, as the message names it: the layer, or `features/<unit>`. */
  scope: string
  allowed: string[]
}

interface MissingRequiredViolation {
  messageId: 'missingRequired'
  name: string
  required: string[]
}

interface MissingRuntimeViolation {
  messageId: 'missingRuntime'
  packageRoot: string
}

type Violation = LayoutViolation | MissingRequiredViolation | MissingRuntimeViolation

/**
 * The directory `dirs[1]` or `dirs[2]` that `entry.segments` forbids, or null. Files directly inside
 * a layer or a unit (`features/<unit>/index.ts`) are not a segment and are never reported.
 */
const findSegmentViolation = (dirs: string[], entry: LayerEntry): LayoutViolation | null => {
  const [layer, second, third] = dirs
  const segments = entry.segments ?? {}
  const perUnit = segments[`${layer}${UNIT_KEY_SUFFIX}`]

  if (perUnit !== undefined) {
    return second !== undefined && third !== undefined && !perUnit.includes(third)
      ? { messageId: 'unknownSegment', name: third, scope: `${layer}/${second}`, allowed: perUnit }
      : null
  }

  const direct = segments[layer!]

  if (direct !== undefined && second !== undefined && !direct.includes(second)) {
    return { messageId: 'unknownSegment', name: second, scope: layer!, allowed: direct }
  }

  return null
}

const findLayoutViolation = (dirs: string[], entry: LayerEntry): LayoutViolation | null => {
  const layer = dirs[0]!

  if (!entry.layers.includes(layer)) {
    return { messageId: 'unknownLayer', name: layer, scope: 'src', allowed: entry.layers }
  }

  return findSegmentViolation(dirs, entry)
}

// Uncached on purpose: an IDE session must see a required folder appear without a restart.
const hasDirectoryAt = (dirPath: string): boolean => {
  return fs.statSync(dirPath, { throwIfNoEntry: false })?.isDirectory() === true
}

/** The violations `filename` commits under its package's entry (layout first), or null when exempt. */
const inspect = (
  filename: string,
  options: Options,
): { violations: Violation[]; type: PackageType; entry: LayerEntry } | null => {
  const packageRoot = findPackageRoot(filename)

  if (packageRoot === null) {
    return null
  }

  const dirs = dirsUnderSrc(packageRoot, filename)

  if (dirs === null) {
    return null
  }

  const type = resolvePackageType(packageRoot)
  const entry = resolveEntry(type, options)

  if (entry === undefined) {
    return null
  }

  assertSegmentKeysNameLayers(type, entry)
  assertRequiredNameLayers(type, entry)

  const violations: Violation[] = []
  const layoutViolation = dirs.length > 0 ? findLayoutViolation(dirs, entry) : null

  if (layoutViolation !== null) {
    violations.push(layoutViolation)
  }

  // The runtime rule applies only to the built-in backend entry: a consumer `backend` option owns its `required`.
  const runtimeBased = type === 'backend' && options.backend === undefined
  const runtime = runtimeBased ? detectBackendRuntime(packageRoot) : null

  if (runtimeBased && runtime === null) {
    violations.push({ messageId: 'missingRuntime', packageRoot })
  }

  const required = runtime === null ? (entry.required ?? []) : REQUIRED_BY_RUNTIME[runtime]

  for (const name of required) {
    if (!hasDirectoryAt(`${packageRoot}/src/${name}`)) {
      violations.push({ messageId: 'missingRequired', name, required })
    }
  }

  return { violations, type, entry }
}

const dataOf = (violation: Violation): Record<string, string> => {
  if (violation.messageId === 'missingRuntime') {
    return { packageRoot: violation.packageRoot }
  }

  if (violation.messageId === 'missingRequired') {
    return {
      name: violation.name,
      required: violation.required
        .map((name) => {
          return `\`src/${name}/\``
        })
        .join(' and '),
    }
  }

  return { name: violation.name, scope: violation.scope, allowed: violation.allowed.join(', ') }
}

export const packageStructure: Rule.RuleModule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Allow only the `src/` layers, and the segments inside them, that belong to the package type, and require the layers it marks as required.',
      recommended: true,
      url: 'https://github.com/ArthurSaenz/infra-kit/tree/main/apps/infra-kit/eslint-plugin#package-structure',
    },
    schema: [
      {
        type: 'object',
        properties: {
          frontend: LAYER_ENTRY_SCHEMA,
          backend: LAYER_ENTRY_SCHEMA,
          lib: LAYER_ENTRY_SCHEMA,
          e2e: LAYER_ENTRY_SCHEMA,
          mobile: LAYER_ENTRY_SCHEMA,
          ignore: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional globs; the rule is skipped for matching files.',
          },
        },
        additionalProperties: false,
      },
    ],
    messages: {
      unknownLayer:
        '`{{name}}` is not an allowed `src/` layer for package type `{{type}}` (allowed: {{allowed}}).{{seeSkill}}',
      unknownSegment:
        '`{{name}}` is not an allowed segment of `{{scope}}` for package type `{{type}}` (allowed: {{allowed}}).{{seeSkill}}',
      missingRuntime:
        'The `{{type}}` package `{{packageRoot}}` declares no runtime, so no controller layer can be required. Add `serverless.yml` with the handlers in `src/controllers_lambda/` (Event Functions), or `src/controllers_server/server.ts` (a Web Function).{{seeSkill}}',
      missingRequired:
        '`src/{{name}}/` is missing: every `{{type}}` package must have {{required}}. Create the folder (a `.gitkeep` keeps it in git while empty); if this persists after creating it, re-run ESLint without `--cache`.{{seeSkill}}',
    },
  },

  create(context) {
    const options = (context.options[0] ?? {}) as Options
    const ignore = options.ignore ?? []

    if (ignore.length > 0 && matchesAnyGlob(context.filename, ignore)) {
      return {}
    }

    const found = inspect(context.filename, options)

    if (found === null || found.violations.length === 0) {
      return {}
    }

    const { violations, type, entry } = found
    // Message templates have no conditionals, so the optional sentence is assembled here.
    const seeSkill = entry.skill ? ` See ${entry.skill} for the ${type} layout.` : ''

    return {
      // Reported on Program so the IDE marks the file from line 1: every file under the offending
      // directory carries the same message, which is how a "red folder" surfaces in the explorer.
      Program(program) {
        for (const violation of violations) {
          context.report({
            node: program,
            messageId: violation.messageId,
            data: { ...dataOf(violation), type, seeSkill },
          })
        }
      },
    }
  },
}
