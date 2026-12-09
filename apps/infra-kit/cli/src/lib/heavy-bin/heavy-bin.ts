import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { z } from 'zod'

const execFileAsync = promisify(execFile)

const PACKAGE_NAME = 'infra-kit'

/**
 * The directory of the `package.json` named `infra-kit`, found by walking up. Not a fixed relative path:
 * a dist chunk and `src/` under vitest sit at different depths.
 *
 * @example
 * findPackageRoot('/repo/apps/infra-kit/cli/dist/chunks') // => '/repo/apps/infra-kit/cli'
 */
export const findPackageRoot = (startDir: string): string => {
  let dir = startDir

  for (;;) {
    try {
      const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) as { name?: unknown }

      if (manifest.name === PACKAGE_NAME) return dir
    } catch {
      // No readable manifest here; keep walking.
    }

    const parent = path.dirname(dir)

    if (parent === dir) throw new Error(`No package.json named "${PACKAGE_NAME}" above ${startDir}`)
    dir = parent
  }
}

/**
 * The hand-written slot runner shipped beside `dist`. It is plain source, so it is the same file in a
 * workspace checkout and in the published package, and it exists while `build` has deleted `dist`.
 *
 * @example
 * heavyBinPath() // => '/repo/apps/infra-kit/cli/bin/ik-heavy.mjs'
 */
export const heavyBinPath = (startDir = path.dirname(fileURLToPath(import.meta.url))): string => {
  return path.join(findPackageRoot(startDir), 'bin', 'ik-heavy.mjs')
}

const heavyStatusSchema = z.object({
  slotCount: z.number().int(),
  portBase: z.number().int(),
  slots: z.array(
    z.object({
      slot: z.number().int(),
      port: z.number().int(),
      state: z.enum(['free', 'held', 'foreign']),
      pid: z.number().int().optional(),
      startedAt: z.number().optional(),
      cmd: z.string().optional(),
      cwd: z.string().optional(),
    }),
  ),
})

export type HeavyStatus = z.infer<typeof heavyStatusSchema>

/**
 * The bin's own `--status --json`, so the CLI never keeps a second copy of the port base or the slot
 * count: a copy would be a second pool the day the two drifted.
 */
export const readHeavyStatus = async (bin = heavyBinPath()): Promise<HeavyStatus> => {
  const { stdout } = await execFileAsync(process.execPath, [bin, '--status', '--json'], { encoding: 'utf8' })

  return heavyStatusSchema.parse(JSON.parse(stdout))
}

/** The `lsof` line that names the process behind a foreign listener on a slot port. */
export const lsofCommand = (port: number): string => {
  return `lsof -nP -iTCP:${port} -sTCP:LISTEN`
}
