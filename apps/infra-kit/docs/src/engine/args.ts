import path from 'node:path'
import { parseArgs } from 'node:util'

export const USAGE = 'usage: docs-engine dev|build --content <dir> --out <dir> [--port <n>]'

export interface EngineArgs {
  mode: 'dev' | 'build'
  contentDir: string
  outDir: string
  port: number
}

/**
 * Parse `docs-engine` argv. Paths resolve against the caller dir; every output path must stay
 * inside it, so a wrong `--out` can never write into the engine or the shared pnpm store.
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
    const rel = path.relative(callerDir, dir)

    if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(`${flag} must be a directory inside ${callerDir}, got ${dir}`)
    }
  }

  return { mode, contentDir, outDir, port }
}
