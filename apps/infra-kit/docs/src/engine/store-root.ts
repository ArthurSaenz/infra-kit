import path from 'node:path'

// The pnpm store layout is `<store>/v<n>/…`. Matching that segment, and the last one, keeps a home
// or repo path that merely contains a `store` dir from being taken for the store.
const STORE_SEGMENT_RE = /[/\\]store[/\\]v\d+[/\\]/g

/**
 * The pnpm store root a dependency's real path lives in, or the dependency's parent dir when it is
 * not in a store (a hoisted `node_modules`).
 *
 * @example
 *     pnpmStoreRoot('/Users/me/Library/pnpm/store/v11/links/@/nitro/3/x/node_modules/nitro')
 *     // => '/Users/me/Library/pnpm/store'
 */
export const pnpmStoreRoot = (dependencyRealPath: string): string => {
  const last = [...dependencyRealPath.matchAll(STORE_SEGMENT_RE)].at(-1)

  if (last === undefined) return path.dirname(dependencyRealPath)

  return dependencyRealPath.slice(0, last.index + '/store'.length)
}
