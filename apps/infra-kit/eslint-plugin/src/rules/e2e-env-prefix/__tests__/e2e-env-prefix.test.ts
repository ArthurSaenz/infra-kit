import tsParser from '@typescript-eslint/parser'
import { Linter } from 'eslint'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import wl from '../../../index'
import { createE2eWorkspace } from '../../../test-utils/e2e-workspace'
import type { E2eWorkspace } from '../../../test-utils/e2e-workspace'
import { e2eEnvPrefix } from '../e2e-env-prefix'

// The rule is gated on the package type, which is read from disk.
describe('e2e-env-prefix', () => {
  let workspace: E2eWorkspace
  let linter: Linter

  const lint = (source: string, packageDir?: string, options: unknown[] = []): string[] => {
    const config: Linter.Config = {
      files: ['**/*.ts'],
      plugins: { '@wl': { rules: { 'e2e-env-prefix': e2eEnvPrefix } } },
      languageOptions: { parser: tsParser },
      rules: { '@wl/e2e-env-prefix': ['error', ...options] as Linter.RuleEntry },
    }

    return linter
      .verify(source, config, { filename: workspace.fileIn('apply-coupon.spec.ts', packageDir) })
      .map((message) => {
        return message.message
      })
  }

  beforeAll(() => {
    workspace = createE2eWorkspace('e2e-env-prefix-')
    linter = new Linter({ cwd: workspace.root })
  })

  afterAll(() => {
    workspace.dispose()
  })

  it.each([
    'const a = process.env.E2E_AUTH_EMAIL',
    'const a = process.env.E2E__BASIC_AUTH_USERNAME',
    "const a = process.env['E2E_AUTH_EMAIL']",
    'const { E2E_AUTH_EMAIL, E2E_AUTH_SECRET: secret, ...rest } = process.env',
    'const a = process.env.CI ? 1 : 0',
    'const a = process.env.INFRA_KIT_E2E',
    'const a = process.env[name]',
    'const { [name]: a } = process.env',
    'const a = config.env.CLIENT_URL',
    'const { CLIENT_URL } = config',
  ])('accepts %s', (source) => {
    expect(lint(source)).toEqual([])
  })

  it.each([
    'const a = process.env.CLIENT_URL',
    "const a = process.env['CLIENT_URL']",
    'const a = process.env?.CLIENT_URL',
    'const a = process.env.CLIENT_URL!',
    'const { CLIENT_URL } = process.env',
    "const { CLIENT_URL: url = 'x' } = process.env",
    "const { 'CLIENT_URL': url } = process.env",
  ])('rejects %s', (source) => {
    expect(lint(source)).toEqual([expect.stringContaining('`CLIENT_URL` has no `E2E_` prefix')])
  })

  it('rejects a name that only contains the prefix, or lacks its underscore', () => {
    expect(lint('const a = [process.env.MY_E2E_URL, process.env.E2EURL]')).toHaveLength(2)
  })

  it('adds `allow` to the default names instead of replacing them', () => {
    const source = 'const a = [process.env.CI, process.env.NODE_ENV, process.env.CLIENT_URL]'

    expect(lint(source, undefined, [{ allow: ['NODE_ENV'] }])).toEqual([expect.stringContaining('`CLIENT_URL`')])
  })

  it('skips packages of another type', () => {
    expect(lint('const a = process.env.CLIENT_URL', 'apps/shop/ui')).toEqual([])
  })

  it('is an error in the recommended preset', () => {
    const severities = [wl.configs?.recommended ?? []].flat().flatMap((block) => {
      return (block as Linter.Config).rules?.['@wl/e2e-env-prefix'] ?? []
    })

    expect(severities).toEqual(['error'])
  })
})
