import { posix } from 'node:path'

/**
 * Finds calls to external services by reading source text. ESLint (`serviceBoundary` in `eslint.config.js`)
 * decides who may import a spawn primitive; this scan covers what an import ban cannot see: which binary a
 * file runs, argv passed as data, dynamic imports and HTTP.
 *
 * It stops accidents, not intent: a binary name built at runtime is not seen.
 */
export interface SourceFile {
  /** Relative to `src/`, with `/` separators. */
  path: string
  text: string
}

/** Each service binary and the one folder that may run it. */
export const BINARY_OWNERS: Record<string, string> = {
  aws: 'integrations/aws/',
  claude: 'integrations/claude/',
  doppler: 'integrations/doppler/',
  gh: 'integrations/gh/',
  git: 'integrations/git/',
  github: 'integrations/github-desktop/',
  launchctl: 'integrations/launchd/',
  orca: 'integrations/orca/',
  pnpm: 'integrations/pnpm/',
}

/** Plain shell tools an adapter may run beside its own binary. */
export const SHELL_TOOLS = ['mkdir', 'sleep']

// `$`, an identifier or a closing paren, then a backtick and the binary. A space or a backtick ends the name.
const TAGGED_CALL = /(?:\$|\b[a-z_]\w*|\))`([a-z][\w-]*)(?=[ `])/gi
// The name alone, or the start of a whole command line: `spawn('git', …)` and `execSync('git status')`.
const LITERAL_ARGV = /\b(?:spawn|exec|nodeSpawn|run|capture)\w*\(\s*['"`]([\w-]+)(?=['"`\s])/g
const DYNAMIC_IMPORT = /import\(\s*['"]([^'"]+)['"]/g
const STATIC_IMPORT = /^(?:import|export) ([\w\s{},*$]*)\bfrom ['"]([^'"]+)['"]/gm

const unique = (values: string[]): string[] => {
  return [...new Set(values)].sort()
}

const captures = (text: string, pattern: RegExp): string[] => {
  return [...text.matchAll(pattern)].map((match) => {
    return match[1] as string
  })
}

/** Without comments, so that one inside an import's braces does not hide the import. */
const withoutComments = (text: string): string => {
  return text
    .replaceAll(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map((line) => {
      const start = line.lastIndexOf('//')

      // A quote after the slashes means that they are part of a string, such as a URL.
      return start === -1 || /['"`]/.test(line.slice(start)) ? line : line.slice(0, start)
    })
    .join('\n')
}

interface StaticImport {
  isTypeOnly: boolean
  /** Runtime names only: `type X` inside the braces is left out. */
  names: string[]
  from: string
}

export const staticImports = (text: string): StaticImport[] => {
  return [...withoutComments(text).matchAll(STATIC_IMPORT)].map((match) => {
    const clause = match[1] as string

    const names = clause
      .replaceAll(/[{}]/g, ',')
      .split(',')
      .map((name) => {
        return name.trim()
      })
      .filter((name) => {
        return name !== '' && !name.startsWith('type ')
      })
      .map((name) => {
        return name.split(' as ')[0] as string
      })

    return { isTypeOnly: clause.startsWith('type '), names, from: match[2] as string }
  })
}

const runsElsewhere = (path: string, binary: string): boolean => {
  const owner = BINARY_OWNERS[binary]

  return owner !== undefined && !path.startsWith(owner)
}

/** `<path> <binary>` for each service binary run outside its owner through a tagged template. */
export const foreignTaggedCalls = (files: SourceFile[]): string[] => {
  return unique(
    files.flatMap(({ path, text }) => {
      return captures(text, TAGGED_CALL)
        .filter((binary) => {
          return runsElsewhere(path, binary)
        })
        .map((binary) => {
          return `${path} ${binary}`
        })
    }),
  )
}

/** The same for a literal first argument. `pnpm` is left out: `dev` runs turbo through it. */
export const foreignLiteralArgv = (files: SourceFile[]): string[] => {
  return unique(
    files.flatMap(({ path, text }) => {
      return captures(text, LITERAL_ARGV)
        .filter((binary) => {
          return binary !== 'pnpm' && runsElsewhere(path, binary)
        })
        .map((binary) => {
          return `${path} ${binary}`
        })
    }),
  )
}

/** A binary an adapter runs that has no owner row, so a new service cannot join unseen. */
export const unlistedAdapterBinaries = (files: SourceFile[]): string[] => {
  return unique(
    files
      .filter(({ path }) => {
        return path.startsWith('integrations/')
      })
      .flatMap(({ path, text }) => {
        return [...captures(text, TAGGED_CALL), ...captures(text, LITERAL_ARGV)]
          .filter((binary) => {
            return !(binary in BINARY_OWNERS) && !SHELL_TOOLS.includes(binary)
          })
          .map((binary) => {
            return `${path} ${binary}`
          })
      }),
  )
}

/** Files outside `home` that import from a path `pattern` matches, types and lazy imports included. */
export const importersOfPath = (pattern: RegExp, home: string, files: SourceFile[]): string[] => {
  return files
    .filter(({ path, text }) => {
      return (
        !path.startsWith(home) &&
        [
          ...staticImports(text).map(({ from }) => {
            return from
          }),
          ...captures(text, DYNAMIC_IMPORT),
        ].some((from) => {
          return pattern.test(from)
        })
      )
    })
    .map(({ path }) => {
      return path
    })
}

/** Words that would tie the tracker port to Jira. */
export const trackerTermsIn = (text: string): string[] => {
  return captures(text, /(jira|atlassian|fixVersion|projectId)/gi)
}

/** Every name a module re-exports or declares as an export. */
export const exportedNames = (text: string): string[] => {
  const declared = captures(text, /^export (?:const|function|class|interface|type) (\w+)/gm)

  const listed = captures(text, /^export (?:type )?\{([^}]*)\}/gm).flatMap((names) => {
    return names
      .split(',')
      .map((name) => {
        return name.trim()
      })
      .filter(Boolean)
  })

  return [...declared, ...listed].sort()
}

/** Whether `from`, as written in the file at `path`, leads into `home`. */
const leadsInto = (home: string, path: string, from: string): boolean => {
  const target = from.startsWith('src/') ? from.slice('src/'.length) : posix.join(posix.dirname(path), from)
  const folder = home.replace(/(?:\/|\.ts)$/, '')

  return target.replace(/\.[jt]s$/, '') === folder || target.startsWith(`${folder}/`)
}

/**
 * Files outside `home` that import `name` at runtime. A namespace or a lazy import of its module counts when
 * the file mentions the name.
 */
export const importersOf = (name: string, home: string, files: SourceFile[]): string[] => {
  return files
    .filter(({ path, text }) => {
      if (path.startsWith(home)) return false

      const isMentioned = new RegExp(String.raw`\b${name}\b`).test(text)

      const isNamed = staticImports(text).some(({ isTypeOnly, names, from }) => {
        return !isTypeOnly && (names.includes(name) || (isMentioned && names[0] === '*' && leadsInto(home, path, from)))
      })

      return (
        isNamed ||
        (isMentioned &&
          captures(text, DYNAMIC_IMPORT).some((from) => {
            return leadsInto(home, path, from)
          }))
      )
    })
    .map(({ path }) => {
      return path
    })
}

const reachesPastAdapter = (specifier: string): boolean => {
  return (
    /^zx(?:\/|$)/.test(specifier) ||
    /^(?:node:)?child_process$/.test(specifier) ||
    /integrations\/[^/]+\/./.test(specifier)
  )
}

/** `<path> <specifier>` for a dynamic import that reaches a spawn primitive or past an adapter's index. */
export const forbiddenDynamicImports = (files: SourceFile[]): string[] => {
  return files.flatMap(({ path, text }) => {
    return captures(text, DYNAMIC_IMPORT)
      .filter(reachesPastAdapter)
      .map((specifier) => {
        return `${path} ${specifier}`
      })
  })
}

/** `<path> <specifier>` for a relative import that leaves one adapter's folder for another's. */
export const importsIntoOtherAdapters = (files: SourceFile[]): string[] => {
  return files
    .filter(({ path }) => {
      return path.startsWith('integrations/')
    })
    .flatMap(({ path, text }) => {
      const home = path.split('/').slice(0, 2).join('/')

      return staticImports(text)
        .filter(({ from }) => {
          const target = posix.join(posix.dirname(path), from)

          return from.startsWith('.') && target.startsWith('integrations/') && !target.startsWith(`${home}/`)
        })
        .map(({ from }) => {
          return `${path} ${from}`
        })
    })
}

export const fetchCallers = (files: SourceFile[]): string[] => {
  return files
    .filter(({ text }) => {
      return /\bfetch\(|= fetch\b/.test(text)
    })
    .map(({ path }) => {
      return path
    })
}

export const nodeHttpImporters = (module: 'http' | 'https', files: SourceFile[]): string[] => {
  return files
    .filter(({ text }) => {
      return staticImports(text).some(({ isTypeOnly, from }) => {
        return !isTypeOnly && (from === `node:${module}` || from === module)
      })
    })
    .map(({ path }) => {
      return path
    })
}
