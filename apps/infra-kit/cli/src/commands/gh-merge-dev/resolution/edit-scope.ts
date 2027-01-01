import path from 'node:path'

const CHECK_CONFIG = /^(?:eslint-suppressions\.json|eslint\.config\..+|tsconfig.*\.json|vitest\.(?:config|setup)\..+)$/

/**
 * Lint, TypeScript and Vitest configuration: editing it can make a check quiet instead of the code
 * right, so a resolver may touch it only where git itself left a conflict.
 *
 * @example
 * matchesCheckConfig('packages/a/tsconfig.build.json') // => true
 */
export const matchesCheckConfig = (file: string): boolean => {
  return CHECK_CONFIG.test(path.posix.basename(file))
}
