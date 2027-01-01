/**
 * @fileoverview
 *
 * The branches a human refused to merge, each with the reason, one file per branch under the shared
 * git dir. Apart from the hand-off records on purpose: a record goes away when its hand-off ends, and
 * the refusal must outlive that. One file each, so two holds stored at once cannot lose one.
 * `gh-merge-dev` writes and obeys them; `release rename` refuses a held branch.
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'

import { branchSlug } from 'src/integrations/git'

import { gitCommonDir } from './merge-dev-records'
import { listStateFiles, readStateFile, writeStateFile } from './state-file'

const holdSchema = z.object({ branch: z.string(), reason: z.string(), createdAt: z.string() })

export type MergeDevHold = z.infer<typeof holdSchema>

const holdsDir = async (cwd: string): Promise<string> => {
  return path.join(await gitCommonDir(cwd), 'infra-kit', 'merge-dev-holds')
}

const holdPath = async (cwd: string, branch: string): Promise<string> => {
  return path.join(await holdsDir(cwd), `${branchSlug(branch)}.json`)
}

/** Every stored hold. Throws on one that cannot be read: the next run would push what was refused. */
export const readHolds = async (cwd: string): Promise<MergeDevHold[]> => {
  const holds = await Promise.all(
    (await listStateFiles(await holdsDir(cwd))).map((file) => {
      return readStateFile(file, (value) => {
        return holdSchema.parse(value)
      })
    }),
  )

  return holds.filter((hold): hold is MergeDevHold => {
    return hold !== null
  })
}

/** Store a hold; `false` when the branch already has one, which then stays as it is. */
export const addHold = async (cwd: string, hold: MergeDevHold): Promise<boolean> => {
  return writeStateFile(await holdPath(cwd, hold.branch), hold, true)
}

export const removeHold = async (cwd: string, branch: string): Promise<void> => {
  await fs.rm(await holdPath(cwd, branch), { force: true })
}
