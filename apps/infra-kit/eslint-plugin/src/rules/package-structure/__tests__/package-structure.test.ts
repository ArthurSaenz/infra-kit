import { PACKAGE_TYPES } from '@slip-stream-kit/config/package-type'
import tsParser from '@typescript-eslint/parser'
import { Linter } from 'eslint'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { resetPackageRootCache } from '../../../utils/package-root'
import { resetPackageTypeCache } from '../../../utils/package-type-reader'
import type { Options, PackageType } from '../package-structure'
import { DEFAULT_ENTRIES, PACKAGE_TYPE_VALUES, packageStructure, resolveEntry } from '../package-structure'

const RULE_ID = '@wl/package-structure'
const SOURCE = 'export const a = 1\n'

describe('package type values', () => {
  // The rule declares its own list so the public .d.ts stays free of the config package; nothing
  // at compile time ties that list to PACKAGE_TYPES, so this runtime check is the whole binding.
  it('lists exactly the package types the config package knows', () => {
    expect([...PACKAGE_TYPE_VALUES]).toEqual([...PACKAGE_TYPES])
  })
})

describe('resolveEntry', () => {
  it('falls back to the built-in entry when the type key is absent', () => {
    expect(resolveEntry('frontend', {})).toBe(DEFAULT_ENTRIES.frontend)
    expect(resolveEntry('backend', { ignore: ['**/x/**'] })).toBe(DEFAULT_ENTRIES.backend)
  })

  it('replaces both layers and skill when the type key is present', () => {
    const entry = resolveEntry('frontend', { frontend: { layers: ['x'] } })

    expect(entry).toEqual({ layers: ['x'] })
    expect(entry?.skill).toBeUndefined()
  })

  it('leaves the backend default without a fixed required list; its runtime decides', () => {
    expect(resolveEntry('backend', {})?.required).toBeUndefined()
    expect(resolveEntry('frontend', {})?.required).toBeUndefined()
    expect(resolveEntry('e2e', {})?.required).toBeUndefined()
  })

  it('drops the default required list when a backend override omits it', () => {
    expect(resolveEntry('backend', { backend: { layers: ['services'] } })?.required).toBeUndefined()
  })

  it('has no entry for lib and mobile by default', () => {
    expect(resolveEntry('lib', {})).toBeUndefined()
    expect(resolveEntry('mobile', {})).toBeUndefined()
  })

  it('returns a consumer-added mobile entry without a skill', () => {
    expect(resolveEntry('mobile', { mobile: { layers: ['app', 'lib'] } })).toEqual({ layers: ['app', 'lib'] })
  })
})

// Message data needs a real package on disk: the type comes from a declared literal in
// `infra-kit.config.ts`, which the rule reads as text — there is no option that forces a type.
describe('message data', () => {
  let root: string
  let linter: Linter

  const packageDirOf = (type: PackageType): string => {
    return path.join(root, 'packages', type)
  }

  // `relDir` is the path below `src/`, so `'features/user/hooks'` exercises the segment level.
  const lint = (type: PackageType, relDir: string, options?: Options): string[] => {
    const filename = path.join(packageDirOf(type), 'src', relDir, 'a.ts')
    const ruleConfig: Linter.RuleEntry = options ? ['error', options] : 'error'

    const config: Linter.Config = {
      files: ['**/*.{ts,tsx,js,jsx}'],
      plugins: { '@wl': { rules: { 'package-structure': packageStructure } } },
      languageOptions: { parser: tsParser },
      rules: { [RULE_ID]: ruleConfig },
    }

    return linter.verify(SOURCE, config, { filename }).map((message) => {
      return message.message
    })
  }

  beforeAll(() => {
    root = mkdtempSync(path.join(tmpdir(), 'package-structure-messages-'))
    linter = new Linter({ cwd: root })

    writeFileSync(path.join(root, 'pnpm-workspace.yaml'), "packages:\n  - 'packages/*'\n")
    writeFileSync(path.join(root, 'package.json'), '{ "name": "fixture", "private": true }\n')

    for (const type of PACKAGE_TYPE_VALUES) {
      mkdirSync(packageDirOf(type), { recursive: true })
      writeFileSync(path.join(packageDirOf(type), 'package.json'), `{ "name": "${type}" }\n`)
      writeFileSync(path.join(packageDirOf(type), 'infra-kit.config.ts'), `export default { type: '${type}' }\n`)
    }

    writeFileSync(path.join(packageDirOf('backend'), 'serverless.yml'), 'service: x\n')

    for (const name of ['controllers_lambda', 'controllers_server']) {
      mkdirSync(path.join(packageDirOf('backend'), 'src', name), { recursive: true })
    }
  })

  afterAll(() => {
    resetPackageRootCache()
    resetPackageTypeCache()
    rmSync(root, { recursive: true, force: true })
  })

  it('points a frontend package at the fe-architect skill', () => {
    const [message] = lint('frontend', 'core')

    expect(message).toContain('/infra-kit:fe-architect')

    expect(message).toBe(
      '`core` is not an allowed `src/` layer for package type `frontend` (allowed: app, features, lib, components, pages, routes, __tests__). See /infra-kit:fe-architect for the frontend layout.',
    )
  })

  it('points a backend package at the be-architect skill', () => {
    expect(lint('backend', 'core')[0]).toContain('/infra-kit:be-architect')
  })

  it('points an e2e package at the e2e-architect skill', () => {
    expect(lint('e2e', 'core')[0]).toContain('/infra-kit:e2e-architect')
  })

  it('renders the type without an article', () => {
    expect(lint('e2e', 'core')[0]).toContain('package type `e2e`')
  })

  it('uses the consumer skill instead of the built-in one', () => {
    const [message] = lint('frontend', 'core', { frontend: { layers: ['app'], skill: 'docs/layout.md' } })

    expect(message).toContain('See docs/layout.md for the frontend layout.')
    expect(message).not.toContain('fe-architect')
  })

  it('drops the See sentence for an empty skill', () => {
    const [message] = lint('frontend', 'core', { frontend: { layers: ['app'], skill: '' } })

    // The template is `(allowed: …).{{seeSkill}}`, so an empty skill leaves the closing `).`
    expect(message).toMatch(/\)\.$/)
    expect(message).not.toContain('See')
  })

  it('has no See sentence for a consumer-added entry without a skill', () => {
    const [message] = lint('mobile', 'core', { mobile: { layers: ['app', 'lib'] } })

    expect(message).toBe('`core` is not an allowed `src/` layer for package type `mobile` (allowed: app, lib).')
  })

  it('is clean for an allowed layer', () => {
    expect(lint('frontend', 'features')).toEqual([])
    expect(lint('backend', 'controllers_server')).toEqual([])
    expect(lint('backend', 'controllers_lambda')).toEqual([])
    expect(lint('backend', 'services/orders/lib')).toEqual([])
    expect(lint('e2e', 'fixtures')).toEqual([])
    expect(lint('e2e', 'tests/checkout/fixtures')).toEqual([])
  })

  it('names the unit a forbidden segment sits in', () => {
    const [message] = lint('frontend', 'features/user/hooks')

    expect(message).toBe(
      '`hooks` is not an allowed segment of `features/user` for package type `frontend` (allowed: containers, components, services, __stories__, __tests__). See /infra-kit:fe-architect for the frontend layout.',
    )

    expect(lint('backend', 'services/orders/fixtures')[0]).toBe(
      '`fixtures` is not an allowed segment of `services/orders` for package type `backend` (allowed: __tests__, lib). See /infra-kit:be-architect for the backend layout.',
    )
  })

  it('names the layer itself for a direct-segment key', () => {
    const options: Options = { backend: { layers: ['services'], segments: { services: ['__tests__'] } } }

    expect(lint('backend', 'services/fixtures', options)[0]).toBe(
      '`fixtures` is not an allowed segment of `services` for package type `backend` (allowed: __tests__).',
    )

    expect(lint('backend', 'services/__tests__', options)).toEqual([])
  })

  it('rejects a segments key that names a layer outside layers', () => {
    const options: Options = { frontend: { layers: ['app'], segments: { 'features/*': ['x'] } } }

    expect(() => {
      return lint('frontend', 'app/x', options)
    }).toThrow('`frontend.segments` key "features/*" names a layer that is not in `frontend.layers` (app)')
  })
})

// Every case owns its package, so a folder created or left out in one can never satisfy another.
describe('required layers', () => {
  let root: string
  let linter: Linter

  const BACKEND_SKILL = ' See /infra-kit:be-architect for the backend layout.'

  const missingMessage = (name: string, musts = '`src/controllers_lambda/` and `src/controllers_server/`'): string => {
    return `\`src/${name}/\` is missing: every \`backend\` package must have ${musts}. Create the folder (a \`.gitkeep\` keeps it in git while empty); if this persists after creating it, re-run ESLint without \`--cache\`.${BACKEND_SKILL}`
  }

  /**
   * Creates `packages/<name>` declared as `type`, with `srcEntries` as directories under `src/`.
   * A backend gets `serverless.yml` (event runtime) unless `runtimeFiles` says otherwise.
   */
  const makePackage = (
    name: string,
    type: PackageType,
    srcEntries: string[],
    runtimeFiles: string[] = type === 'backend' ? ['serverless.yml'] : [],
  ): void => {
    const packageDir = path.join(root, 'packages', name)

    mkdirSync(path.join(packageDir, 'src'), { recursive: true })
    writeFileSync(path.join(packageDir, 'package.json'), `{ "name": "${name}" }\n`)
    writeFileSync(path.join(packageDir, 'infra-kit.config.ts'), `export default { type: '${type}' }\n`)

    for (const entry of srcEntries) {
      mkdirSync(path.join(packageDir, 'src', entry), { recursive: true })
    }

    for (const file of runtimeFiles) {
      mkdirSync(path.dirname(path.join(packageDir, file)), { recursive: true })
      writeFileSync(path.join(packageDir, file), '')
    }
  }

  const lint = (name: string, relFile: string, options?: Options): string[] => {
    const ruleConfig: Linter.RuleEntry = options ? ['error', options] : 'error'

    const config: Linter.Config = {
      files: ['**/*.{ts,tsx,js,jsx}'],
      plugins: { '@wl': { rules: { 'package-structure': packageStructure } } },
      languageOptions: { parser: tsParser },
      rules: { [RULE_ID]: ruleConfig },
    }

    return linter
      .verify(SOURCE, config, { filename: path.join(root, 'packages', name, 'src', relFile) })
      .map((message) => {
        return message.message
      })
  }

  beforeAll(() => {
    root = mkdtempSync(path.join(tmpdir(), 'package-structure-required-'))
    linter = new Linter({ cwd: root })

    writeFileSync(path.join(root, 'pnpm-workspace.yaml'), "packages:\n  - 'packages/*'\n")
    writeFileSync(path.join(root, 'package.json'), '{ "name": "fixture", "private": true }\n')
  })

  afterAll(() => {
    resetPackageRootCache()
    resetPackageTypeCache()
    rmSync(root, { recursive: true, force: true })
  })

  it('requires only controllers_lambda of an event-only package', () => {
    makePackage('event-only', 'backend', ['services/x', '__tests__'])

    for (const file of ['a.ts', 'services/x/index.ts', '__tests__/a.test.ts']) {
      expect(lint('event-only', file)).toEqual([missingMessage('controllers_lambda', '`src/controllers_lambda/`')])
    }

    mkdirSync(path.join(root, 'packages', 'event-only', 'src', 'controllers_lambda'))

    expect(lint('event-only', 'a.ts')).toEqual([])
  })

  it('still allows controllers_server in an event-only package', () => {
    makePackage('event-gitkeep', 'backend', ['controllers_lambda', 'controllers_server'])

    expect(lint('event-gitkeep', 'controllers_server/a.ts')).toEqual([])
  })

  it('requires only controllers_server of a web-only package', () => {
    makePackage('web-only', 'backend', ['services/x', 'controllers_server'], ['src/controllers_server/server.ts'])

    expect(lint('web-only', 'a.ts')).toEqual([])
    expect(lint('web-only', 'services/x/index.ts')).toEqual([])
  })

  it('requires both controller layers of a mixed package', () => {
    makePackage(
      'mixed-no-lambda',
      'backend',
      ['controllers_server'],
      ['serverless.yml', 'src/controllers_server/server.ts'],
    )

    expect(lint('mixed-no-lambda', 'a.ts')).toEqual([missingMessage('controllers_lambda')])

    makePackage('mixed-ok', 'backend', ['controllers_lambda'], ['serverless.yml', 'src/controllers_server/server.ts'])

    expect(lint('mixed-ok', 'a.ts')).toEqual([])
  })

  it('reports missingRuntime for a backend with neither runtime file, naming both fixes', () => {
    makePackage('no-runtime', 'backend', ['services'], [])

    const messages = lint('no-runtime', 'services/a.ts')

    expect(messages).toHaveLength(1)
    expect(messages[0]).toContain('`backend` package')
    expect(messages[0]).toContain(path.join(root, 'packages', 'no-runtime'))
    expect(messages[0]).toContain('`serverless.yml`')
    expect(messages[0]).toContain('`src/controllers_lambda/`')
    expect(messages[0]).toContain('`src/controllers_server/server.ts`')
    expect(messages[0]).toContain(BACKEND_SKILL)
  })

  it('accepts a required folder that holds only a .gitkeep', () => {
    makePackage('gitkeep', 'backend', ['controllers_lambda', 'controllers_server'])
    writeFileSync(path.join(root, 'packages', 'gitkeep', 'src', 'controllers_server', '.gitkeep'), '')

    expect(lint('gitkeep', 'a.ts')).toEqual([])
    expect(lint('gitkeep', 'controllers_server/a.ts')).toEqual([])
  })

  it('requires nothing of frontend, e2e and lib packages', () => {
    makePackage('fe', 'frontend', ['features'])
    makePackage('tests', 'e2e', ['tests'])
    makePackage('shared', 'lib', ['anything'])

    expect(lint('fe', 'main.ts')).toEqual([])
    expect(lint('fe', 'features/a.ts')).toEqual([])
    expect(lint('tests', 'tests/a.ts')).toEqual([])
    expect(lint('shared', 'anything/a.ts')).toEqual([])
  })

  it('does not accept a file in place of a required folder', () => {
    makePackage('file-not-dir', 'backend', [])
    writeFileSync(path.join(root, 'packages', 'file-not-dir', 'src', 'controllers_lambda'), '')

    expect(lint('file-not-dir', 'a.ts')).toEqual([missingMessage('controllers_lambda', '`src/controllers_lambda/`')])
  })

  it('reports the unknown layer before the missing folder', () => {
    makePackage('core-and-missing', 'backend', ['core'])

    const messages = lint('core-and-missing', 'core/a.ts')

    expect(messages).toHaveLength(2)
    expect(messages[0]).toContain('`core` is not an allowed `src/` layer for package type `backend`')
    expect(messages[1]).toBe(missingMessage('controllers_lambda', '`src/controllers_lambda/`'))
  })

  it('checks nothing when a backend override omits required', () => {
    makePackage('override', 'backend', ['services'], [])

    expect(lint('override', 'services/a.ts', { backend: { layers: ['services'] } })).toEqual([])
  })

  it('honours a consumer required list', () => {
    makePackage('custom-required', 'mobile', ['app'])

    expect(lint('custom-required', 'app/a.ts', { mobile: { layers: ['app', 'lib'], required: ['lib'] } })).toEqual([
      '`src/lib/` is missing: every `mobile` package must have `src/lib/`. Create the folder (a `.gitkeep` keeps it in git while empty); if this persists after creating it, re-run ESLint without `--cache`.',
    ])
  })

  it('rejects a required name outside layers', () => {
    makePackage('required-outside', 'backend', ['services'])

    expect(() => {
      return lint('required-outside', 'services/a.ts', { backend: { layers: ['services'], required: ['handlers'] } })
    }).toThrow('`backend.required` names "handlers", which is not in `backend.layers` (services)')
  })

  it('rejects a nested required path in the schema', () => {
    makePackage('required-nested', 'backend', ['a'])

    expect(() => {
      return lint('required-nested', 'a/x.ts', { backend: { layers: ['a/b'], required: ['a/b'] } })
    }).toThrow(`Value "a/b" should match pattern "^[^/]+$"`)
  })
})
