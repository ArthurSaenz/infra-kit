import { readdirSync } from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'

export const USAGE = 'usage: docs-engine dev|build --content <dir> --out <dir> [--port <n>]'

export interface EngineArgs {
  mode: 'dev' | 'build'
  contentDir: string
  outDir: string
  port: number
}

// `..foo` is a legal dir name inside `parent`; only `..` itself or `../…` leaves it.
const liesInside = (parent: string, child: string): boolean => {
  const rel = path.relative(parent, child)

  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
}

const listDir = (dir: string): string[] => {
  try {
    return readdirSync(dir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []

    throw error
  }
}

/**
 * Parse `docs-engine` argv. Paths resolve against the caller dir; every output path must stay
 * inside it, so a wrong `--out` can never write into the engine or the shared pnpm store. Nitro
 * empties the output dir on every build, so `--out` must not overlap `--content` and must be
 * absent, empty, or an earlier engine output (it has the `nitro.json` Nitro writes).
 *
 * @example
 *     parseEngineArgs(['build', '--content', 'content', '--out', '.output'], process.cwd())
 */
export const parseEngineArgs = (argv: string[], callerDir: string): EngineArgs => {
  const { positionals, values } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      content: { type: 'string' },
      out: { type: 'string' },
      port: { type: 'string', default: '3030' },
    },
  })

  const [mode, ...rest] = positionals

  if ((mode !== 'dev' && mode !== 'build') || rest.length > 0) throw new Error(USAGE)
  if (values.content === undefined || values.out === undefined) throw new Error(USAGE)

  const port = Number(values.port)

  if (!Number.isInteger(port) || port <= 0 || port > 65_535)
    throw new Error(`--port must be a TCP port, got ${values.port}`)

  const contentDir = path.resolve(callerDir, values.content)
  const outDir = path.resolve(callerDir, values.out)

  for (const [flag, dir] of [
    ['--content', contentDir],
    ['--out', outDir],
  ]) {
    if (!liesInside(callerDir, dir)) throw new Error(`${flag} must be a directory inside ${callerDir}, got ${dir}`)
  }

  if (outDir === contentDir || liesInside(contentDir, outDir) || liesInside(outDir, contentDir)) {
    throw new Error(`--out ${outDir} and --content ${contentDir} must not overlap: the build empties --out`)
  }

  const existing = listDir(outDir)

  if (existing.length > 0 && !existing.includes('nitro.json')) {
    throw new Error(
      `--out ${outDir} holds files that are not an earlier docs-engine build; the build would delete them`,
    )
  }

  return { mode, contentDir, outDir, port }
}
