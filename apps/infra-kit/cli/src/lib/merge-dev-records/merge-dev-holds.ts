/**
 * @fileoverview
 *
 * The branches a human refused to merge, each with the reason, in one file under the shared git dir.
 * Apart from the hand-off records on purpose: a record goes away when its hand-off ends, and the
 * refusal must outlive that. `gh-merge-dev` writes and obeys it; `release rename` refuses a held branch.
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { z } from 'zod'

import { OperationError } from 'src/lib/errors/operation-error'

import { gitCommonDir } from './merge-dev-records'

const holdsSchema = z.array(z.object({ branch: z.string(), reason: z.string(), createdAt: z.string() }))

export type MergeDevHold = z.infer<typeof holdsSchema>[number]

export const holdsPath = async (cwd: string): Promise<string> => {
  return path.join(await gitCommonDir(cwd), 'infra-kit', 'merge-dev-holds.json')
}

/**
 * Every stored hold; none when the file does not exist. Throws when it exists and cannot be read.
 */
// Never "no holds" for a broken file: the next run would push what the human refused.
export const readHolds = async (cwd: string): Promise<MergeDevHold[]> => {
  const file = await holdsPath(cwd)

  try {
    return holdsSchema.parse(JSON.parse(await fs.readFile(file, 'utf8')))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []

    throw new OperationError(error, {
      operation: 'read which release branches are held',
      stderrExcerpt: `${file} is not readable as a list of holds`,
      remediation: 'a human must repair that file, or delete it and hold the branches again',
    })
  }
}

/** Replace the stored holds. The rename makes it atomic: a killed write cannot leave half a file. */
export const writeHolds = async (cwd: string, holds: MergeDevHold[]): Promise<void> => {
  const file = await holdsPath(cwd)
  const draft = `${file}.${process.pid}`

  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(draft, `${JSON.stringify(holds, null, 2)}\n`)
  await fs.rename(draft, file)
}
