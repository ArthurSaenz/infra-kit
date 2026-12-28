import fs from 'node:fs/promises'
import path from 'node:path'

/**
 * The turbo workspace and path a deploy targets: what it names, else the app its script sits in.
 *
 * @example
 * await resolveApp('/repo', 'apps/client/api', {}) // apps/client/api/package.json name: backend-api => { app: 'backend-api', appPath: 'apps/client/api' }
 */
export const resolveApp = async (
  root: string,
  scriptDir: string | undefined,
  named: { app?: string; appPath?: string },
): Promise<{ app: string; appPath: string }> => {
  const appPath = named.appPath ?? scriptDir

  if (appPath === undefined) {
    throw new Error('pass app and appPath, or put the deploy script in the app it deploys')
  }

  if (named.app !== undefined) return { app: named.app, appPath }

  try {
    const manifest = JSON.parse(await fs.readFile(path.join(root, appPath, 'package.json'), 'utf-8')) as {
      name?: string
    }

    if (manifest.name) return { app: manifest.name, appPath }
  } catch {
    // Falls through to the error below, which names the fix.
  }

  throw new Error(`${appPath} has no package.json name to deploy; pass app explicitly`)
}
