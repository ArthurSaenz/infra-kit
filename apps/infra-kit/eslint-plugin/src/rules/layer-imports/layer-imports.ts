import type { Rule } from 'eslint'

import {
  DEFAULT_ROOT_ALIAS,
  IMPORT_SELECTORS,
  fileDirsUnderSrc,
  readImportSource,
  resolveUnderSrc,
  srcDirOf,
} from '../../utils/import-target'
import { findPackageRoot } from '../../utils/package-root'
import { resolvePackageType } from '../../utils/package-type-reader'
import { matchesAnyGlob } from '../../utils/path-match'

export interface Options {
  /** Folders under `src/`, lowest level first; folders in one inner array share a level. */
  layers?: string[][]
  /** Type-only imports carry no runtime edge, so they may point at any level. */
  allowTypeImports?: boolean
  /** The alias that maps to the package's `src/`. */
  rootAlias?: string
  /** Globs; the rule is skipped for matching files. */
  ignore?: string[]
  /** Folders whose subfolders may not import each other (`commands/a` → `commands/b`). */
  isolate?: string[]
}

// `renderer` and `mobile` are entry points like `app`: they mount pages, nothing imports them.
// A test assembles its own environment (global styles, app providers) the way an entry point does,
// and it is not part of the runtime graph the layers protect.
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/

const matchesTestFile = (filename: string): boolean => {
  return filename.includes('/__tests__/') || TEST_FILE.test(filename)
}

export const DEFAULT_LAYERS: string[][] = [
  ['lib', 'components', 'shared', 'assets', 'styles', 'data'],
  ['core', 'entities'],
  ['features'],
  ['pages', 'routes'],
  ['app', 'renderer', 'mobile'],
]

// `lib` and `services` share a level: `service-public-api` owns that edge (`libRuntimeImport`), with
// its `libRuntimeAllow` escape for composition roots. This rule only keeps controllers on top.
export const BACKEND_LAYERS: string[][] = [
  ['lib', 'config', 'services'],
  ['controllers_lambda', 'controllers_server'],
]

/** The built-in levels for the package `filename` lives in, or null where `src/` has no layering (e2e). */
const defaultLayersOf = (filename: string): string[][] | null => {
  const packageRoot = findPackageRoot(filename)
  const type = packageRoot === null ? null : resolvePackageType(packageRoot)

  if (type === 'e2e') {
    return null
  }

  return type === 'backend' ? BACKEND_LAYERS : DEFAULT_LAYERS
}

const levelIndex = (layers: readonly string[][]): Map<string, number> => {
  return new Map(
    layers.flatMap((level, index) => {
      return level.map((layer): [string, number] => {
        return [layer, index]
      })
    }),
  )
}

const describeOrder = (layers: readonly string[][]): string => {
  return layers
    .map((level) => {
      return level.join(', ')
    })
    .join(' → ')
}

export const layerImports: Rule.RuleModule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Allow imports only to the same or a lower layer of `src/` (lib/components → entities → features → pages/routes → app; in a backend lib/config/services → controllers_lambda/controllers_server).',
      recommended: true,
      url: 'https://github.com/ArthurSaenz/infra-kit/tree/main/apps/infra-kit/eslint-plugin#layer-imports',
    },
    schema: [
      {
        type: 'object',
        properties: {
          layers: {
            type: 'array',
            items: { type: 'array', items: { type: 'string' }, minItems: 1 },
            minItems: 1,
            description: 'Folders under `src/`, lowest level first; folders in one inner array share a level.',
          },
          allowTypeImports: {
            type: 'boolean',
            description: 'Whether type-only imports may point at a higher layer (default true).',
          },
          rootAlias: { type: 'string', description: 'The alias that maps to `src/` (default `#root`).' },
          ignore: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional globs; the rule is skipped for matching files.',
          },
          isolate: {
            type: 'array',
            items: { type: 'string' },
            description: 'Folders whose subfolders may not import each other (`commands/a` → `commands/b`).',
          },
        },
        additionalProperties: false,
      },
    ],
    messages: {
      upward:
        '`{{fromLayer}}` cannot import `{{specifier}}` from the higher layer `{{toLayer}}`. Layers import only their own level or below: {{order}}. Move the shared code down into a lower layer, or pass it in from above.',
      sibling:
        '`{{fromLayer}}/{{fromUnit}}` cannot import `{{specifier}}` from its sibling `{{fromLayer}}/{{toUnit}}`: folders under `{{fromLayer}}/` are isolated from each other. Move the shared code down into a lower layer, or pass it in from above.',
    },
  },

  create(context) {
    const options = (context.options[0] ?? {}) as Options
    const filename = context.filename.split('\\').join('/')
    const srcDir = srcDirOf(filename)

    const ignore = options.ignore ?? []
    const defaultLayers = defaultLayersOf(filename)

    if (
      srcDir === null ||
      defaultLayers === null ||
      matchesTestFile(filename) ||
      (ignore.length > 0 && matchesAnyGlob(filename, ignore))
    ) {
      return {}
    }

    const layers = options.layers ?? defaultLayers
    const levels = levelIndex(layers)
    const [fromLayer, fromUnit] = fileDirsUnderSrc(filename, srcDir)
    const fromLevel = fromLayer === undefined ? undefined : levels.get(fromLayer)

    // A file directly in `src/` (main.tsx) or in an unlisted folder has no level to compare against.
    if (fromLayer === undefined || fromLevel === undefined) {
      return {}
    }

    const allowTypeImports = options.allowTypeImports ?? true
    const rootAlias = options.rootAlias ?? DEFAULT_ROOT_ALIAS
    const isolated = fromUnit !== undefined && (options.isolate ?? []).includes(fromLayer)

    const check = (node: Rule.Node): void => {
      const source = readImportSource(node)

      if (source === null || (allowTypeImports && source.typeOnly)) {
        return
      }

      const [toLayer, toUnit] = resolveUnderSrc(filename, srcDir, source.specifier, rootAlias) ?? []
      const toLevel = toLayer === undefined ? undefined : levels.get(toLayer)

      if (isolated && toLayer === fromLayer && toUnit !== undefined && toUnit !== fromUnit) {
        context.report({
          node: source.node,
          messageId: 'sibling',
          data: { fromLayer, fromUnit: fromUnit!, toUnit, specifier: source.specifier },
        })

        return
      }

      if (toLevel === undefined || toLevel <= fromLevel) {
        return
      }

      context.report({
        node: source.node,
        messageId: 'upward',
        data: { fromLayer, toLayer: toLayer!, specifier: source.specifier, order: describeOrder(layers) },
      })
    }

    return Object.fromEntries(
      IMPORT_SELECTORS.map((selector) => {
        return [selector, check]
      }),
    )
  },
}
