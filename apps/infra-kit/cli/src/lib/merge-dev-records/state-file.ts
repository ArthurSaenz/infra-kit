import fs from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'

import { OperationError } from 'src/lib/errors/operation-error'

/**
 * The JSON in `file`, or `null` when there is no such file. Throws when it exists and cannot be read
 * or does not parse: "unreadable" taken for "absent" would discard someone's work, or a refusal.
 */
export const readStateFile = async <T>(file: string, parse: (value: unknown) => T): Promise<T | null> => {
  try {
    return parse(JSON.parse(await fs.readFile(file, 'utf8')))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null

    throw new OperationError(error, {
      operation: 'read the merge-dev state',
      stderrExcerpt: `${file} is not readable`,
      remediation: 'a human must look at that file, then repair or remove it',
    })
  }
}

/**
 * Write `value` so that no reader ever sees half of it. With `exclusive` it returns `false`, and
 * writes nothing, when the file already exists.
 */
export const writeStateFile = async (file: string, value: unknown, exclusive = false): Promise<boolean> => {
  const draft = `${file}.${process.pid}.draft`

  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(draft, `${JSON.stringify(value, null, 2)}\n`)

  if (!exclusive) {
    await fs.rename(draft, file)

    return true
  }

  try {
    await fs.link(draft, file)

    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false

    throw error
  } finally {
    await fs.rm(draft, { force: true })
  }
}

/** The `.json` files of a state directory, sorted; none when it does not exist. */
export const listStateFiles = async (dir: string): Promise<string[]> => {
  const names = await fs.readdir(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [] as string[]

    throw error
  })

  return names
    .filter((name) => {
      return name.endsWith('.json')
    })
    .sort()
    .map((name) => {
      return path.join(dir, name)
    })
}
