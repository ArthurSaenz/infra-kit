import path from 'node:path'
import { describe, expect, it } from 'vitest'

import { checkPackageName, expectedAppPackageName } from '../package-name-check'

const ROOT = path.join(path.sep, 'repo')

const dirOf = (relDir: string): string => {
  return path.join(ROOT, ...relDir.split('/'))
}

describe('expectedAppPackageName', () => {
  it.each([
    ['apps/client/api', 'client-api'],
    ['apps/client/ui', 'client-ui'],
    ['apps/client/tests', 'client-e2e'],
    ['apps/client/mobile-app', 'client-mobile'],
    ['apps/config-handler/api', 'config-handler-api'],
    ['apps/widgets/search-sdk', 'widgets-search-sdk'],
    ['apps/seo/prerender', 'seo-prerender'],
    ['apps/seo/seo-destinations', 'seo-destinations'],
  ])('%s → %s', (relDir, expected) => {
    expect(expectedAppPackageName(ROOT, dirOf(relDir))).toBe(expected)
  })

  it.each(['packages/lib-data', 'apps/client', 'apps/special/ui/pages/xmas', 'vendor/packages/auth-be'])(
    'has no opinion on %s',
    (relDir) => {
      expect(expectedAppPackageName(ROOT, dirOf(relDir))).toBeNull()
    },
  )

  it('has no opinion on the repo root', () => {
    expect(expectedAppPackageName(ROOT, ROOT)).toBeNull()
  })
})

describe('checkPackageName', () => {
  it('passes a private app package named after its path', () => {
    const checks = checkPackageName(ROOT, dirOf('apps/client/ui'), { name: 'client-ui', private: true })

    expect(checks).toEqual([{ name: 'package-name', status: 'pass', message: 'matches the apps/ path' }])
  })

  it('warns on a private app package with another name, naming the expected one', () => {
    const checks = checkPackageName(ROOT, dirOf('apps/client/ui'), { name: 'website-ui', private: true })

    expect(checks).toHaveLength(1)
    expect(checks[0]).toMatchObject({ name: 'package-name', status: 'warn' })
    expect(checks[0]?.message).toContain('"website-ui" should be "client-ui"')
    expect(checks[0]?.message).toContain('apps/client/ui')
  })

  it('warns on a private app package with no name', () => {
    const checks = checkPackageName(ROOT, dirOf('apps/client/ui'), { private: true })

    expect(checks[0]).toMatchObject({ name: 'package-name', status: 'warn' })
  })

  it('skips a published package, which keeps its registry name', () => {
    expect(checkPackageName(ROOT, dirOf('apps/infra-kit/cli'), { name: 'infra-kit' })).toEqual([])
    expect(checkPackageName(ROOT, dirOf('apps/infra-kit/cli'), { name: 'infra-kit', private: false })).toEqual([])
  })

  it('skips a package outside apps/<app>/<leaf>', () => {
    expect(checkPackageName(ROOT, dirOf('packages/lib-data'), { name: '@pkg/lib-data', private: true })).toEqual([])
  })
})
