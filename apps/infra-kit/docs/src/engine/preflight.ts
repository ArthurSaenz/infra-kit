import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'

const readVersion = (packageJsonPath: string): string => {
  return (JSON.parse(readFileSync(packageJsonPath, 'utf8')) as { version: string }).version
}

// A range like `^19.2.0` or `1.170.0`; a workspace protocol (`catalog:`) has no major until
// pnpm rewrites it on pack, so it is not compared.
const majorOf = (versionOrRange: string): number | undefined => {
  const match = /^[\^~>=v\s]*(\d+)/.exec(versionOrRange)

  return match ? Number(match[1]) : undefined
}

// An exact pin (`1.170.0`) is matched in full: the TanStack peers move in lockstep with the Start
// plugin the engine itself loads.
const isExactPin = (range: string): boolean => {
  return /^v?\d+\.\d+\.\d+(?:-[\w.]+)?$/.test(range.trim())
}

const matchesRange = (range: string, version: string): boolean => {
  if (isExactPin(range)) return range.trim().replace(/^v/, '') === version

  const wanted = majorOf(range)

  return wanted === undefined || majorOf(version) === wanted
}

/**
 * Find the package dir Node would load `name` from for a file in `fromDir`: the nearest
 * `node_modules/<name>` walking up. Walked by hand on purpose — the pnpm bin shim exports a
 * `NODE_PATH` holding the engine's own dependencies, which `require.resolve` would honour, so a
 * caller with no peers would pass.
 */
const findInstalledPackage = (fromDir: string, name: string): string | undefined => {
  let dir = path.resolve(fromDir)

  for (;;) {
    const candidate = path.join(dir, 'node_modules', name, 'package.json')

    if (existsSync(candidate)) return candidate

    const parent = path.dirname(dir)

    if (parent === dir) return undefined

    dir = parent
  }
}

/**
 * Check that the caller installs every engine peer in the engine's range: the exact version for a
 * pinned peer, the major for a caret or tilde range. Vite resolves these
 * from its root (the caller), not from the engine: TanStack Start puts them in `resolve.dedupe`
 * and `optimizeDeps.include`. Returns one message per problem; empty means ready.
 *
 * @example
 *     const problems = checkPeers(process.cwd(), { react: '^19.2.0' })
 */
export const checkPeers = (callerDir: string, peers: Record<string, string>): string[] => {
  const problems: string[] = []

  for (const [name, range] of Object.entries(peers)) {
    const installed = findInstalledPackage(callerDir, name)

    if (installed === undefined) {
      problems.push(`${name} is not installed; add "${name}": "${range}" to ${path.join(callerDir, 'package.json')}`)
      continue
    }

    const version = readVersion(installed)

    if (!matchesRange(range, version)) {
      problems.push(`${name} ${version} does not match the engine's peer range ${range}`)
    }
  }

  return problems
}
