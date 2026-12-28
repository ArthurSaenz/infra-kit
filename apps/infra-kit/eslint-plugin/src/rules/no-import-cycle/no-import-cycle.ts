import type { Linter, Rule } from 'eslint'

import { groupEdges, pathTo, readImportGraph, resolveSourceFile, reverseEdges, stepsTo } from '../../utils/import-graph'
import type { Edges, ImportGraph } from '../../utils/import-graph'
import {
  DEFAULT_ROOT_ALIAS,
  IMPORT_SELECTORS,
  matchesTestFile,
  readImportSource,
  srcDirOf,
} from '../../utils/import-target'
import { matchesAnyGlob } from '../../utils/path-match'

export interface Options {
  /** Folders under `src/` whose subfolders are modules (`lib` → `lib/a`, `lib/b`). */
  modules?: string[]
  /** The alias that maps to the package's `src/`. */
  rootAlias?: string
  /** Globs; the rule is skipped for matching files. */
  ignore?: string[]
}

/**
 * The module a file belongs to: `lib/a` for a folder listed in `modules`, the top folder otherwise.
 * A file with no such folder around it (`src/types.ts`, `src/lib/x.ts`) is a module of its own.
 */
const moduleOf = (file: string, srcDir: string, modules: ReadonlySet<string>): string => {
  const segments = file.slice(srcDir.length + 1).split('/')

  return segments.slice(0, modules.has(segments[0]!) ? 2 : 1).join('/')
}

interface ReversedGraph {
  files: Edges
  modules: Edges
}

// Both reversals are the same for every file of a run, so they are kept for as long as the graph is.
const reversedGraphs = new WeakMap<ImportGraph, Map<string, ReversedGraph>>()

const reverseGraph = (graph: ImportGraph, srcDir: string, modules: ReadonlySet<string>): ReversedGraph => {
  const byModules = reversedGraphs.get(graph) ?? new Map<string, ReversedGraph>()
  const key = [...modules].join('\0')
  const known = byModules.get(key)

  if (known !== undefined) {
    return known
  }

  const reversed: ReversedGraph = {
    files: reverseEdges(graph.edges),
    modules: reverseEdges(
      groupEdges(graph.edges, (file) => {
        return moduleOf(file, srcDir, modules)
      }),
    ),
  }

  byModules.set(key, reversed)
  reversedGraphs.set(graph, byModules)

  return reversed
}

export const noImportCycle: Rule.RuleModule = {
  meta: {
    type: 'problem',
    docs: {
      description: 'Forbid runtime import cycles between files of `src/` and, with `modules`, between its modules.',
      recommended: false,
      url: 'https://github.com/ArthurSaenz/infra-kit/tree/main/apps/infra-kit/eslint-plugin#no-import-cycle',
    },
    schema: [
      {
        type: 'object',
        properties: {
          modules: {
            type: 'array',
            items: { type: 'string' },
            description: 'Folders under `src/` whose subfolders are modules that must not form a cycle.',
          },
          rootAlias: { type: 'string', description: 'The alias that maps to `src/` (default `#root`).' },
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
      fileCycle:
        '`{{specifier}}` closes an import cycle: {{chain}}. Move the shared code into a file both sides import, or pass it in as an argument.',
      moduleCycle:
        '`{{specifier}}` closes an import cycle between modules: {{chain}}. Move the shared code into a module both sides import, or pass it in as an argument.',
    },
  },

  create(context) {
    const options = (context.options[0] ?? {}) as Options
    const filename = context.filename.split('\\').join('/')
    const srcDir = srcDirOf(filename)
    const ignore = options.ignore ?? []

    if (srcDir === null || matchesTestFile(filename) || (ignore.length > 0 && matchesAnyGlob(filename, ignore))) {
      return {}
    }

    const rootAlias = options.rootAlias ?? DEFAULT_ROOT_ALIAS
    const graph = readImportGraph(context.languageOptions.parser as Linter.Parser, srcDir, rootAlias)

    if (graph === null) {
      return {}
    }

    const modules = new Set(options.modules)
    const reversed = reverseGraph(graph, srcDir, modules)
    const fileSteps = stepsTo(reversed.files, filename)
    const ownModule = moduleOf(filename, srcDir, modules)
    const moduleSteps = modules.size > 0 ? stepsTo(reversed.modules, ownModule) : null

    const findCycle = (target: string): { messageId: string; nodes: string[] } | null => {
      const filePath = pathTo(fileSteps, target, filename)

      if (filePath !== null) {
        const nodes = [filename, ...filePath].map((file) => {
          return file.slice(srcDir.length + 1)
        })

        return { messageId: 'fileCycle', nodes }
      }

      const targetModule = moduleOf(target, srcDir, modules)

      if (moduleSteps === null || targetModule === ownModule) {
        return null
      }

      const modulePath = pathTo(moduleSteps, targetModule, ownModule)

      return modulePath === null ? null : { messageId: 'moduleCycle', nodes: [ownModule, ...modulePath] }
    }

    const check = (node: Rule.Node): void => {
      const source = readImportSource(node)

      if (source === null || source.typeOnly) {
        return
      }

      const target = resolveSourceFile(graph.files, filename, srcDir, source.specifier, rootAlias)
      const cycle = target === null ? null : findCycle(target)

      if (cycle !== null) {
        context.report({
          node: source.node,
          messageId: cycle.messageId,
          data: { specifier: source.specifier, chain: cycle.nodes.join(' → ') },
        })
      }
    }

    return Object.fromEntries(
      IMPORT_SELECTORS.map((selector) => {
        return [selector, check]
      }),
    )
  },
}
