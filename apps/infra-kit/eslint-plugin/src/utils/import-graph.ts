import type { Linter, Rule } from 'eslint'
import fs from 'node:fs'
import path from 'node:path'

import { IMPORT_SELECTORS, matchesTestFile, readImportSource, resolveUnderSrc } from './import-target'

const SOURCE_FILE = /\.[cm]?[jt]sx?$/
const DECLARATION_FILE = /\.d\.[cm]?ts$/
const JS_EXTENSION = /\.[cm]?jsx?$/

const EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']

// TypeScript's order: `./w` is `w.tsx` before it is `w/index.ts`.
const RESOLVED_SUFFIXES = [
  ...EXTENSIONS,
  ...EXTENSIONS.map((extension) => {
    return `/index${extension}`
  }),
]

const SKIPPED_DIRS = new Set(['node_modules', '__tests__'])
// `tokens` and `comments` hold no imports, and `parent` leads back up.
const SKIPPED_KEYS = new Set(['parent', 'tokens', 'comments'])
const IMPORT_NODE_TYPES = new Set<string>(IMPORT_SELECTORS)

/** A lint run sees one state of the disk; an editor process lives for hours, so the graph is re-read after this. */
const FRESH_MS = 2000

interface AstNode {
  type: string
  [key: string]: unknown
}

interface ParsedFile {
  mtimeMs: number
  size: number
  /** Specifiers of the runtime imports; type-only imports leave no edge. */
  specifiers: string[]
}

export type Edges = ReadonlyMap<string, readonly string[]>

export interface ImportGraph {
  files: ReadonlySet<string>
  /** Runtime imports between the package's own source files, tests excluded. */
  edges: Edges
}

interface CachedGraph {
  readAt: number
  parsed: Map<string, ParsedFile>
  graph: ImportGraph
}

// A checkout or an editor can remove a folder during the walk; what is gone has no imports.
const readDir = (dir: string): fs.Dirent[] => {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
}

const listSourceFiles = (dir: string): string[] => {
  return readDir(dir).flatMap((entry) => {
    const full = `${dir}/${entry.name}`

    if (entry.isDirectory()) {
      return SKIPPED_DIRS.has(entry.name) ? [] : listSourceFiles(full)
    }

    return SOURCE_FILE.test(entry.name) && !DECLARATION_FILE.test(entry.name) && !matchesTestFile(full) ? [full] : []
  })
}

const matchesAstNode = (value: unknown): value is AstNode => {
  return typeof value === 'object' && value !== null && typeof (value as { type?: unknown }).type === 'string'
}

const childNodesOf = (node: AstNode): AstNode[] => {
  return Object.entries(node)
    .filter(([key]) => {
      return !SKIPPED_KEYS.has(key)
    })
    .flatMap(([, value]) => {
      return value as unknown
    })
    .filter(matchesAstNode)
}

/** Every node under `root`; a dynamic `import()` can sit at any depth. */
const collectImportNodes = (root: AstNode): AstNode[] => {
  const found: AstNode[] = []
  const queue: AstNode[] = [root]

  // `for…of` over an array visits the entries pushed while it runs.
  for (const node of queue) {
    if (IMPORT_NODE_TYPES.has(node.type)) {
      found.push(node)
    }

    // One push per node: spreading a generated file's statement list overflows the call stack.
    for (const child of childNodesOf(node)) {
      queue.push(child)
    }
  }

  return found
}

const parseProgram = (parser: Linter.Parser, code: string, filename: string): AstNode => {
  const options = {
    ecmaVersion: 'latest',
    sourceType: 'module',
    ecmaFeatures: { jsx: filename.endsWith('x') },
    filePath: filename,
  }

  return ('parseForESLint' in parser
    ? parser.parseForESLint(code, options).ast
    : parser.parse(code, options)) as unknown as AstNode
}

const readSpecifiers = (parser: Linter.Parser, filename: string): string[] => {
  let program: AstNode

  try {
    program = parseProgram(parser, fs.readFileSync(filename, 'utf8'), filename)
  } catch {
    // A file that does not parse is reported when ESLint lints that file itself; here it has no edges.
    return []
  }

  return collectImportNodes(program).flatMap((node) => {
    const source = readImportSource(node as unknown as Rule.Node)

    return source === null || source.typeOnly ? [] : [source.specifier]
  })
}

// `resolveUnderSrc` answers null for `src/` itself: the layer rules have no layer to compare there.
const matchesSrcRoot = (filename: string, srcDir: string, specifier: string, rootAlias: string): boolean => {
  return (
    specifier === rootAlias ||
    (specifier.startsWith('.') && path.posix.resolve(path.posix.dirname(filename), specifier) === srcDir)
  )
}

/** The source file `specifier` names, or null for a package, an asset, a test or a missing file. */
export const resolveSourceFile = (
  files: ReadonlySet<string>,
  filename: string,
  srcDir: string,
  specifier: string,
  rootAlias: string,
): string | null => {
  const segments = matchesSrcRoot(filename, srcDir, specifier, rootAlias)
    ? []
    : resolveUnderSrc(filename, srcDir, specifier, rootAlias)

  if (segments === null) {
    return null
  }

  const base = [srcDir, ...segments].join('/').replace(/\/$/, '')
  // `./a.js` names `./a.ts` in a package that writes the emitted extension, and the source wins.
  const bases = JS_EXTENSION.test(base) ? [base.replace(JS_EXTENSION, ''), base] : [base]

  const candidates = bases.flatMap((candidate) => {
    return [
      candidate,
      ...RESOLVED_SUFFIXES.map((suffix) => {
        return candidate + suffix
      }),
    ]
  })

  return (
    candidates.find((candidate) => {
      return files.has(candidate)
    }) ?? null
  )
}

const parseFiles = (
  parser: Linter.Parser,
  files: ReadonlySet<string>,
  previous: ReadonlyMap<string, ParsedFile> | undefined,
): Map<string, ParsedFile> => {
  return new Map(
    [...files].flatMap((file): [string, ParsedFile][] => {
      const stat = fs.statSync(file, { throwIfNoEntry: false })

      // Removed since the walk, or a dangling symlink such as an Emacs lock (`.#a.ts`).
      if (stat === undefined) {
        return []
      }

      const { mtimeMs, size } = stat
      const known = previous?.get(file)

      return known !== undefined && known.mtimeMs === mtimeMs && known.size === size
        ? [[file, known]]
        : [[file, { mtimeMs, size, specifiers: readSpecifiers(parser, file) }]]
    }),
  )
}

// Keyed by parser as well: a graph read with a parser that cannot read TypeScript has no edges, and
// must not answer for one that can.
const graphs = new WeakMap<Linter.Parser, Map<string, CachedGraph>>()

/** The runtime import graph of the source files under `srcDir`, or null when there is no such folder. */
export const readImportGraph = (parser: Linter.Parser, srcDir: string, rootAlias: string): ImportGraph | null => {
  const byKey = graphs.get(parser) ?? new Map<string, CachedGraph>()
  const key = `${rootAlias}\0${srcDir}`
  const cached = byKey.get(key)

  graphs.set(parser, byKey)

  if (cached !== undefined && Date.now() - cached.readAt < FRESH_MS) {
    return cached.graph
  }

  if (!fs.existsSync(srcDir)) {
    return null
  }

  const files = new Set(listSourceFiles(srcDir))
  const parsed = parseFiles(parser, files, cached?.parsed)

  const edges = new Map(
    [...parsed].map(([file, { specifiers }]): [string, string[]] => {
      return [
        file,
        specifiers.flatMap((specifier) => {
          return resolveSourceFile(files, file, srcDir, specifier, rootAlias) ?? []
        }),
      ]
    }),
  )

  const graph: ImportGraph = { files, edges }

  // Stamped after the read: a first read of a large package can outlast the window by itself.
  byKey.set(key, { readAt: Date.now(), parsed, graph })

  return graph
}

/** `edges` between groups of files: `groupOf` names the group, and an edge inside one group is dropped. */
export const groupEdges = (edges: Edges, groupOf: (file: string) => string): Edges => {
  const grouped = new Map<string, Set<string>>()

  for (const [file, targets] of edges) {
    const from = groupOf(file)
    const groupTargets = grouped.get(from) ?? new Set<string>()

    grouped.set(from, groupTargets)

    for (const target of targets) {
      const to = groupOf(target)

      if (to !== from) {
        groupTargets.add(to)
      }
    }
  }

  return new Map(
    [...grouped].map(([group, targets]): [string, string[]] => {
      return [group, [...targets]]
    }),
  )
}

export const reverseEdges = (edges: Edges): Edges => {
  const reversed = new Map<string, string[]>()

  for (const [from, targets] of edges) {
    for (const to of targets) {
      const sources = reversed.get(to) ?? []

      sources.push(from)
      reversed.set(to, sources)
    }
  }

  return reversed
}

/**
 * For every node that reaches `goal`, its next step on a shortest path there. `goal` itself has no
 * entry, and its own outgoing edges are never read: the linted buffer may be newer than the disk.
 */
export const stepsTo = (reversed: Edges, goal: string): Map<string, string> => {
  const steps = new Map<string, string>()
  const queue = [goal]

  // `for…of` over an array visits the entries pushed while it runs.
  for (const node of queue) {
    for (const source of reversed.get(node) ?? []) {
      if (source !== goal && !steps.has(source)) {
        steps.set(source, node)
        queue.push(source)
      }
    }
  }

  return steps
}

/** The nodes from `start` to `goal`, both included, or null when `start` does not reach it. */
export const pathTo = (steps: ReadonlyMap<string, string>, start: string, goal: string): string[] | null => {
  const path = [start]

  for (let node = start; node !== goal;) {
    const next = steps.get(node)

    if (next === undefined) {
      return null
    }

    path.push(next)
    node = next
  }

  return path
}
