import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { $ } from 'zx'

import { atomicWriteFileSync } from 'src/lib/constants'
import { PROD_ENV, PROD_OBSERVABILITY_CONFIG, foldRetiredProdName } from 'src/lib/doppler-token-config'

/**
 * Only the `env-load` command names an ENVIRONMENT. A bare `prod_observability` in the same file can
 * mean the Doppler config, which keeps its name — so nothing but this phrase is ever rewritten.
 */
const RETIRED_COMMAND = new RegExp(`(env-load\\s+(?:-c|--config)[ =])${PROD_OBSERVABILITY_CONFIG}\\b`, 'g')

/** The same phrase for `git grep -E`, which has no `\s`. */
const RETIRED_COMMAND_GREP = `env-load +(-c|--config)[ =]${PROD_OBSERVABILITY_CONFIG}`

const matchesTokenMap = (value: unknown): value is Record<string, string> => {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const renameInStore = (storePath: string): boolean => {
  let parsed: unknown

  try {
    parsed = JSON.parse(fs.readFileSync(storePath, 'utf-8'))
  } catch {
    // Absent or malformed: every reader of the store reports a malformed one with its fix.
    return false
  }

  if (!matchesTokenMap(parsed)) return false

  const envs: unknown = (parsed as Record<string, unknown>).envs

  if (!matchesTokenMap(envs) || !(PROD_OBSERVABILITY_CONFIG in envs)) return false

  atomicWriteFileSync(storePath, `${JSON.stringify({ ...parsed, envs: foldRetiredProdName(envs) }, null, 2)}\n`, 0o600)

  return true
}

/**
 * Rename the retired key in EVERY project's token store on this machine, not only the current one: the
 * run after an update starts from `$HOME`, and a project it does not discover must still end up renamed.
 *
 * @example
 * renameProdInTokenStores() // => ['hulyo-monorepo', 'travelist-monorepo']
 */
export const renameProdInTokenStores = (): string[] => {
  const projectsDir = path.join(os.homedir(), '.infra-kit', 'projects')

  if (!fs.existsSync(projectsDir)) return []

  return fs.readdirSync(projectsDir).filter((project) => {
    return renameInStore(path.join(projectsDir, project, 'tokens.json'))
  })
}

/**
 * Tracked files that still tell a reader to run `env-load` with the retired name. With `write`, each is
 * rewritten in place; without, they are only named.
 *
 * @example
 * await renameProdInRepoCommands('/r', { write: true }) // => ['devops/grafana/README.md']
 */
export const renameProdInRepoCommands = async (root: string, { write }: { write: boolean }): Promise<string[]> => {
  const found = await $({ cwd: root, quiet: true, nothrow: true })`git grep -lIzE ${RETIRED_COMMAND_GREP}`

  const files = found.stdout.split('\0').filter(Boolean)

  if (write) {
    for (const file of files) {
      const filePath = path.join(root, file)

      atomicWriteFileSync(filePath, fs.readFileSync(filePath, 'utf-8').replaceAll(RETIRED_COMMAND, `$1${PROD_ENV}`))
    }
  }

  return files
}
