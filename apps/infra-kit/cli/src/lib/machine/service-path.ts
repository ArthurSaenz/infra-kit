import fs from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'

/** What the daemon must be able to start by name; a PATH without them is not worth keeping. */
export const REQUIRED_COMMANDS = ['infra-kit', 'git', 'pnpm'] as const

const hasDirectory = (dir: string): boolean => {
  return fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory() ?? false
}

const hasExecutable = (file: string): boolean => {
  try {
    fs.accessSync(file, fs.constants.X_OK)

    return fs.statSync(file).isFile()
  } catch {
    return false
  }
}

/**
 * A caller's PATH reduced to what stays true after the caller is gone: no missing or relative directory, and
 * no `node_modules/.bin`, which a package script puts in front and which belongs to one checkout.
 *
 * @example
 * servicePath('/repo/node_modules/.bin:/usr/bin:/gone:/usr/bin') // => '/usr/bin'
 */
export const servicePath = (callerPath: string): string => {
  const dirs = callerPath.split(delimiter).filter((dir) => {
    return isAbsolute(dir) && !/\/node_modules\/\.bin\/?$/.test(dir) && hasDirectory(dir)
  })

  return [...new Set(dirs)].join(delimiter)
}

/** The {@link REQUIRED_COMMANDS} that `path` does not find. */
export const unresolvedCommands = (path: string): string[] => {
  const dirs = path.split(delimiter).filter(Boolean)

  return REQUIRED_COMMANDS.filter((command) => {
    return !dirs.some((dir) => {
      return hasExecutable(join(dir, command))
    })
  })
}
