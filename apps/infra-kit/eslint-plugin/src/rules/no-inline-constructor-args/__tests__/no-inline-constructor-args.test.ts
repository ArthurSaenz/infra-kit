import tsParser from '@typescript-eslint/parser'
import { Linter } from 'eslint'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { resetPackageRootCache } from '../../../utils/package-root'
import { resetPackageTypeCache } from '../../../utils/package-type-reader'
import type { Options } from '../no-inline-constructor-args'
import { noInlineConstructorArgs } from '../no-inline-constructor-args'

const BACKEND = 'apps/client/api'

const IMPORTS = [
  "import { ServiceOrder, ServiceEvents, AlpConnector, ValidationManager, RedisConnector } from '@pkg/core'",
  "import { MongoConnector, LeadCampaignsManager, LeadIntake, MongoLeadCampaignsStore } from '@pkg/core'",
  "import { ManagedError } from '@pkg/lib-core'",
  "import { X } from './x'",
  '',
].join('\n')

interface LintOptions {
  options?: Options
  relPath?: string
  packageDir?: string
  parser?: 'ts' | 'espree'
}

// The rule reads the package type from `infra-kit.config.ts`, so every case needs a real package.
describe('no-inline-constructor-args', () => {
  let root: string
  let linter: Linter

  const lint = (code: string, lintOptions: LintOptions = {}): Linter.LintMessage[] => {
    const { options, relPath = 'lib/wiring.ts', packageDir = BACKEND, parser = 'ts' } = lintOptions

    const config: Linter.Config = {
      files: ['**/*.{ts,mts,js}'],
      plugins: { '@wl': { rules: { 'no-inline-constructor-args': noInlineConstructorArgs } } },
      ...(parser === 'ts' ? { languageOptions: { parser: tsParser } } : {}),
      rules: { '@wl/no-inline-constructor-args': options ? ['warn', options] : 'warn' },
    }

    return linter.verify(code, config, { filename: path.join(root, packageDir, 'src', relPath) })
  }

  const idsOf = (code: string, lintOptions?: LintOptions): (string | null | undefined)[] => {
    return lint(IMPORTS + code, lintOptions).map((message) => {
      return message.messageId
    })
  }

  const messagesOf = (code: string, lintOptions?: LintOptions): string[] => {
    return lint(IMPORTS + code, lintOptions).map((message) => {
      return message.message
    })
  }

  const makePackage = (dir: string, type: string): void => {
    mkdirSync(path.join(root, dir), { recursive: true })
    writeFileSync(path.join(root, dir, 'package.json'), `{ "name": "${type}" }\n`)
    writeFileSync(path.join(root, dir, 'infra-kit.config.ts'), `export default { type: '${type}' }\n`)
  }

  beforeAll(() => {
    root = mkdtempSync(path.join(tmpdir(), 'no-inline-constructor-args-'))
    linter = new Linter({ cwd: root })

    writeFileSync(path.join(root, 'pnpm-workspace.yaml'), "packages:\n  - 'apps/*/*'\n  - 'packages/*'\n")
    writeFileSync(path.join(root, 'package.json'), '{ "name": "fixture", "private": true }\n')
    makePackage(BACKEND, 'backend')
    makePackage('apps/client/ui', 'frontend')
    makePackage('packages/utils', 'lib')
  })

  afterAll(() => {
    rmSync(root, { recursive: true, force: true })
    resetPackageRootCache()
    resetPackageTypeCache()
  })

  describe('valid (§3.4)', () => {
    it.each([
      [
        '1 identifiers, members, literals',
        "new ServiceOrder(logger, repoOrders, ctx.obs.metrics, undefined, 'x', -1, null)",
      ],
      ['2 as', 'new ServiceOrder(repoOrders as unknown as any)'],
      ['2 satisfies', 'new ServiceOrder(repo satisfies Repo)'],
      ['2 non-null', 'new ServiceOrder(orderEvents!)'],
      ['2 type assertion', 'new ServiceOrder(<Repo>repo)'],
      ['2 await', 'async function f() { return new ServiceOrder(await dbPromise) }'],
      ['3 call-free object', "new MongoConnector(logger, { connectionURL: process.env['MONGO_URL'] || '' })"],
      ['4 this member', 'class A { b() { return new ServiceOrder(this.repo) } }'],
      ['4 template literal', `new ServiceOrder(\`\${host}/x\`)`],
      ['4 type arguments', 'new ServiceOrder<Foo<Bar>>(dep)'],
      ['13 spread identifier', 'new ServiceOrder(...deps)'],
      ['17 arrow', 'new ServiceOrder((x) => build(x))'],
      ['17 function', 'new ServiceOrder(function () { return f() })'],
      ['17 class expression', 'new ServiceOrder(class { run() { return f() } })'],
      ['17 class field initializer', 'new ServiceOrder(class { x = f() })'],
      ['17 object method', 'new ServiceOrder({ build() { return f() } })'],
      ['18 coercion', 'new RedisConnector(logger, Number(redisCommandTimeout))'],
      ['18 nested coercions', 'new RedisConnector(String(Boolean(BigInt(x))))'],
      ['20 Set', 'new Set(a.map(f))'],
      ['20 Map', 'new Map(Object.entries(x))'],
      ['20 URL', 'new URL(base())'],
      ['20 Date', 'new Date(Date.now())'],
      ['20 Error', 'new Error(format())'],
      ['20 URLSearchParams', 'new URLSearchParams(build())'],
      ['20 AggregateError', 'new AggregateError(errs.map(f))'],
      ['20 undeclared name', 'new Undeclared(f())'],
      ['21 globalThis', 'new globalThis.Foo(f())'],
      ['21 window', 'new window.Foo(f())'],
      ['26 declare class', 'declare class Foo {}\nnew Foo(f())'],
      ['26 declare const', 'declare const Bar: new (x: unknown) => unknown\nnew Bar(f())'],
      ['26 declare global', 'declare global { class Baz {} }\nnew Baz(f())'],
      ['26 inside declare namespace', 'declare namespace NS { class C {}\nconst v = new C(f()) }'],
      ['26 inside declare module', "declare module 'x' { class D {}\nconst v = new D(f()) }"],
      ['26 inside global block', 'global { class G {}\nconst v = new G(f()) }'],
      ['27 this member root', 'class A { b() { return new this.Ctor(f()) } }'],
      ['27 call root', 'new (pick())(f())'],
      ['27 wrapped root', 'new (X as any)(f())'],
      ['28 thrown', 'throw new ManagedError(format(e))'],
      ['29 thrown as never', 'throw new ManagedError(format(e)) as never'],
      ['29 thrown non-null', 'throw (new ManagedError(format(e)))!'],
      ['29 thrown satisfies', 'throw new ManagedError(format(e)) satisfies Error'],
      ['29 thrown type assertion', 'throw <Error>new ManagedError(format(e))'],
      ['32 type alias', 'type Set = number\nnew Set(a.map(f))'],
      ['32 interface', 'interface Map<K, V> { x: 1 }\nnew Map(f())'],
      ['32 import type', "import type { URL } from 'x'\nnew URL(base())"],
      ['32 inline type import', "import { type Response } from 'y'\nnew Response(f())"],
      ['no arguments', 'new ServiceOrder()'],
      ['array without calls', 'new ServiceOrder([dep, , other])'],
      ['type annotation in argument', 'new ServiceOrder(dep as ReturnType<typeof f>)'],
    ])('%s', (_label, code) => {
      expect(idsOf(code)).toEqual([])
    })

    it('35 JSX argument in a .tsx backend file', () => {
      const messages = linter.verify(
        `${IMPORTS}new ServiceOrder(<Foo />)`,
        {
          files: ['**/*.tsx'],
          plugins: { '@wl': { rules: { 'no-inline-constructor-args': noInlineConstructorArgs } } },
          languageOptions: { parser: tsParser, parserOptions: { ecmaFeatures: { jsx: true } } },
          rules: { '@wl/no-inline-constructor-args': 'warn' },
        },
        { filename: path.join(root, BACKEND, 'src/lib/view.tsx') },
      )

      expect(messages).toEqual([])
    })
  })

  describe('invalid (§3.4)', () => {
    it.each([
      ['5 chained call', 'new ServiceOrder(new ServiceEvents(BOOKING_SOURCE.hulyo).forOrders())', ['inlineCall']],
      ['6 inline new', 'new AlpConnector(logger, new ValidationManager(logger))', ['inlineNew']],
      ['7 wrap', 'new AlpConnector(instrumentHttpClient(httpClientManager, m, SUPPLIER.alp))', ['inlineCall']],
      ['8 as', 'new ServiceOrder(createEvents() as any)', ['inlineCall']],
      ['8 non-null', 'new ServiceOrder((createEvents())!)', ['inlineCall']],
      ['8 await', 'async function g() { return new ServiceOrder(await createEvents()) }', ['inlineCall']],
      ['8 satisfies', 'new ServiceOrder(createEvents() satisfies Events)', ['inlineCall']],
      [
        '9 object property new',
        'new LeadCampaignsManager({ features: F, campaigns: new MongoLeadCampaignsStore(gateway) })',
        ['inlineProperty'],
      ],
      [
        '10 any class name',
        'new LeadIntake({ features: F, campaigns: new MongoLeadCampaignsStore(gateway) })',
        ['inlineProperty'],
      ],
      ['11 one report per object', 'new ServiceOrder({ a: f(), b: new G() })', ['inlineProperty']],
      ['12 array element', 'new ServiceOrder([dep, createEvents()])', ['inlineElement']],
      ['13 spread argument', 'new ServiceOrder(...makeDeps())', ['inlineCall']],
      ['13 spread property', 'new ServiceOrder({ ...makeDeps() })', ['inlineProperty']],
      ['13 spread element', 'new ServiceOrder([...makeDeps()])', ['inlineElement']],
      ['14 conditional', 'new ServiceOrder(flag ? a : createB())', ['inlineCall']],
      ['14 logical', 'new ServiceOrder(a ?? createB())', ['inlineCall']],
      ['15 template expression', `new ServiceOrder(\`\${getHost()}/x\`)`, ['inlineCall']],
      ['15 tagged template', 'new ServiceOrder(sql`select 1`)', ['inlineCall']],
      ['16 optional call', 'new ServiceOrder(ctx?.getEvents())', ['inlineCall']],
      ['16 member of call', 'new ServiceOrder(getCtx().metrics)', ['inlineCall']],
      ['16 this call', 'class A { b() { return new ServiceOrder(this.db()) } }', ['inlineCall']],
      ['16 dynamic import', "new ServiceOrder(import('./x'))", ['inlineCall']],
      ['16 computed member key', 'new ServiceOrder(deps[key()])', ['inlineCall']],
      ['16 unary', 'new ServiceOrder(!isReady())', ['inlineCall']],
      ['19 coercion of a call', 'new RedisConnector(logger, Number(getTimeout()))', ['inlineCall']],
      ['19 member coercion', 'new RedisConnector(Number.parseInt(x))', ['inlineCall']],
      ['19 coercion of a new', 'new RedisConnector(String(new Y()))', ['inlineCall']],
      ['22 imported shadow', "import { Map } from 'immutable'\nnew Map(a.map(f))", ['inlineCall']],
      ['22 class shadow', 'class Set {}\nnew Set(f())', ['inlineCall']],
      ['23 namespace import', "import * as ns from './ns'\nnew ns.Foo(f())", ['inlineCall']],
      ['23 computed member on parameter', "function h(deps) { return new deps['ServiceOrder'](f()) }", ['inlineCall']],
      ['23 deep member', "import * as a from './a'\nnew a.b.C(f())", ['inlineCall']],
      ['24 parameter', 'function build(Ctor) { return new Ctor(f()) }', ['inlineCall']],
      [
        '25 destructured',
        'async function s() { const { InvokeCommand } = await import(m)\nclient.send(new InvokeCommand({ Payload: new TextEncoder().encode(s) })) }',
        ['inlineProperty'],
      ],
      ['30 assigned error', 'const e = new ManagedError(format(e))', ['inlineCall']],
      ['30 returned error', 'function r() { return new ManagedError(format(e)) }', ['inlineCall']],
      ['30 rejected error', 'Promise.reject(new ManagedError(f()))', ['inlineCall']],
      ['31 nested in a global', 'new Set([new X(f())])', ['inlineCall']],
      ['33 node builtin value import', "import { URL } from 'node:url'\nnew URL(base())", ['inlineCall']],
      ['enum value binding', 'enum E { A }\nnew E(f())', ['inlineCall']],
      ['namespace value binding (consensus record)', 'namespace N { export class Y {} }\nnew N.Y(f())', ['inlineCall']],
      ['class inside a non-ambient namespace', 'namespace N { class Y {}\nconst v = new Y(f()) }', ['inlineCall']],
      ['private member callee', 'class A { static #C = class {}\nm(a) { return new a.#C(f()) } }', ['inlineCall']],
      ['coercion with one failing argument', 'new X(Number(x, f()))', ['inlineCall']],
      ['parameter under a non-module declare', 'declare const v = (C) => new C(f())', ['inlineCall']],
      ['wrapped object literal', 'new ServiceOrder({ a: f() } as Deps)', ['inlineProperty']],
      ['wrapped array literal', 'new ServiceOrder([f()] as Deps)', ['inlineElement']],
      ['local const class', 'const K = makeClass()\nnew K(f())', ['inlineCall']],
      ['two failing arguments', 'new ServiceOrder(f(), dep, new G())', ['inlineCall', 'inlineNew']],
    ])('%s', (_label, code, expected) => {
      expect(idsOf(code)).toEqual(expected)
    })

    it('reports a variable bound in an enclosing scope', () => {
      expect(idsOf('function outer() { return () => new X(f()) }')).toEqual(['inlineCall'])
    })
  })

  describe('report data and location', () => {
    it('inlineCall names the argument index and class', () => {
      expect(messagesOf('new ServiceOrder(dep, new ServiceEvents(B).forOrders())')).toEqual([
        'Argument 2 of `new ServiceOrder(…)` is an inline call. Assign it to a named `const` and pass the name: a composition root lists every dependency by name.',
      ])
    })

    it('inlineNew names the inner class', () => {
      expect(messagesOf('new AlpConnector(logger, new ValidationManager(logger))')).toEqual([
        'Argument 2 of `new AlpConnector(…)` builds `ValidationManager` inline. Assign it to a named `const` and pass the name: a composition root lists every dependency by name.',
      ])
    })

    it.each([
      ['member inner', 'new X(new ns.Inner())', 'Inner'],
      ['computed string inner', "new X(new ns['Inner']())", 'Inner'],
      ['computed non-literal inner', 'new X(new ns[k]())', '…'],
      ['call-root inner', 'new X(new (pick())())', '…'],
      ['inner new under a member', 'new X(new Y().z)', 'Y'],
    ])('inlineNew inner for %s', (_label, code, inner) => {
      expect(messagesOf(code)).toEqual([
        `Argument 1 of \`new X(…)\` builds \`${inner}\` inline. Assign it to a named \`const\` and pass the name: a composition root lists every dependency by name.`,
      ])
    })

    it.each([
      ['identifier key', 'new X({ a: dep, campaigns: f() })', 'campaigns'],
      ['string key', "new X({ 'my-key': f() })", 'my-key'],
      ['numeric key', 'new X({ 1: f() })', '1'],
      ['computed key', 'new X({ [k]: f() })', '[computed]'],
      ['computed key with a call', 'new X({ [k()]: dep })', '[computed]'],
      ['spread property', 'new X({ ...make() })', '...'],
    ])('inlineProperty key for %s', (_label, code, key) => {
      expect(messagesOf(code)).toEqual([
        `Property \`${key}\` of argument 1 of \`new X(…)\` is built inline. Assign it to a named \`const\` and pass the name.`,
      ])
    })

    it('inlineElement names the 1-based element and argument', () => {
      expect(messagesOf('new X(dep, [a, , b, f()])')).toEqual([
        'Element 4 of argument 2 of `new X(…)` is built inline. Assign it to a named `const` and pass the name.',
      ])
    })

    it.each([
      ['member', "import * as ns from './ns'\nnew ns.Foo(f())", 'Foo'],
      ['computed string member', "function h(deps) { return new deps['ServiceOrder'](f()) }", 'ServiceOrder'],
      ['computed non-literal member', 'function h(deps, k) { return new deps[k](f()) }', 'deps'],
      ['computed number member', 'function h(deps) { return new deps[0](f()) }', 'deps'],
    ])('className for a %s callee', (_label, code, className) => {
      expect(messagesOf(code)).toEqual([
        `Argument 1 of \`new ${className}(…)\` is an inline call. Assign it to a named \`const\` and pass the name: a composition root lists every dependency by name.`,
      ])
    })

    it('reports on the property, the element and the argument nodes', () => {
      const [property, element, argument] = lint(
        `${IMPORTS}new X({ a: dep,\n  b: f() })\nnew X([dep,\n  f()])\nnew X(dep,\n  g())`,
      )

      expect([property?.line, property?.column, property?.endColumn]).toEqual([6, 3, 9])
      expect([element?.line, element?.column, element?.endColumn]).toEqual([8, 3, 6])
      expect([argument?.line, argument?.column, argument?.endColumn]).toEqual([10, 3, 6])
    })
  })

  describe('options', () => {
    it('ignoreClasses skips a matching class', () => {
      const code =
        'async function s() { const { InvokeCommand } = await import(m)\nnew InvokeCommand({ Payload: f() }) }'

      expect(idsOf(code, { options: { ignoreClasses: ['Command$'] } })).toEqual([])
      expect(idsOf(code, { options: { ignoreClasses: ['^Other$'] } })).toEqual(['inlineProperty'])
    })

    it('ignoreClasses matches the class name, not the root (case 33)', () => {
      const code = "import { URL } from 'node:url'\nnew URL(base())"

      expect(idsOf(code, { options: { ignoreClasses: ['^URL$'] } })).toEqual([])

      expect(idsOf("import * as ns from './ns'\nnew ns.Foo(f())", { options: { ignoreClasses: ['^ns$'] } })).toEqual([
        'inlineCall',
      ])
    })

    it('ignoreClasses with an invalid regex throws, naming the option', () => {
      expect(() => {
        return idsOf('new X(dep)', { options: { ignoreClasses: ['('] } })
      }).toThrow(/invalid regex in `ignoreClasses`/)
    })

    it('ignoreClasses with an invalid regex throws outside a backend too', () => {
      expect(() => {
        return idsOf('new X(dep)', { options: { ignoreClasses: ['['] }, packageDir: 'packages/utils' })
      }).toThrow(/ignoreClasses/)
    })

    it('allowCalls admits a pure wrap (case 7)', () => {
      const code = 'new AlpConnector(instrumentHttpClient(httpClientManager, m, SUPPLIER.alp))'

      expect(idsOf(code, { options: { allowCalls: ['Number', 'instrumentHttpClient'] } })).toEqual([])

      expect(
        idsOf('new AlpConnector(instrumentHttpClient(make()))', { options: { allowCalls: ['instrumentHttpClient'] } }),
      ).toEqual(['inlineCall'])
    })

    it('allowCalls replaces the default (case 18)', () => {
      expect(idsOf('new RedisConnector(logger, Number(redisCommandTimeout))', { options: { allowCalls: [] } })).toEqual(
        ['inlineCall'],
      )
    })

    it('allowCalls never admits a new or a tagged template of an allowed name', () => {
      expect(idsOf('new X(new Number(x))')).toEqual(['inlineNew'])
      expect(idsOf('new X(String`x`)')).toEqual(['inlineCall'])
    })

    it('allowObjectPropertyCalls exempts property values (case 9)', () => {
      const options = { allowObjectPropertyCalls: true }

      expect(
        idsOf('new LeadCampaignsManager({ features: F, campaigns: new MongoLeadCampaignsStore(gateway) })', {
          options,
        }),
      ).toEqual([])

      expect(idsOf('new X({ a: { b: f() } })', { options })).toEqual([])
    })

    it('allowObjectPropertyCalls keeps spreads and computed keys checked (case 13)', () => {
      const options = { allowObjectPropertyCalls: true }

      expect(messagesOf('new X({ a: f(), ...makeDeps() })', { options })).toEqual([
        'Property `...` of argument 1 of `new X(…)` is built inline. Assign it to a named `const` and pass the name.',
      ])

      expect(idsOf('new X({ [key()]: dep })', { options })).toEqual(['inlineProperty'])
      expect(idsOf('new X({ [key]: f() })', { options })).toEqual([])
    })

    it('allowObjectPropertyCalls leaves non-object arguments checked', () => {
      expect(idsOf('new X(f(), [g()])', { options: { allowObjectPropertyCalls: true } })).toEqual([
        'inlineCall',
        'inlineElement',
      ])
    })

    it('allowObjectPropertyCalls false is the strict default', () => {
      expect(idsOf('new X({ a: f() })', { options: { allowObjectPropertyCalls: false } })).toEqual(['inlineProperty'])
    })

    it('ignore skips matching files (case 34)', () => {
      expect(idsOf('new X(f())', { options: { ignore: ['**/lib/**'] } })).toEqual([])
      expect(idsOf('new X(f())', { options: { ignore: ['**/controllers/**'] } })).toEqual(['inlineCall'])
    })

    it.each([
      ['options not an object', 'x'],
      ['ignoreClasses not an array', { ignoreClasses: 'x' }],
      ['ignoreClasses item not a string', { ignoreClasses: [1] }],
      ['allowCalls not an array', { allowCalls: 'x' }],
      ['allowCalls item not a string', { allowCalls: [1] }],
      ['allowObjectPropertyCalls not a boolean', { allowObjectPropertyCalls: 'yes' }],
      ['ignore not an array', { ignore: 'x' }],
      ['ignore item not a string', { ignore: [1] }],
    ])('%s is a schema error', (_label, options) => {
      expect(() => {
        return idsOf('new X(dep)', { options: options as Options })
      }).toThrow(/Value .* should be|must be/)
    })

    it('an unknown option key is a schema error', () => {
      expect(() => {
        return idsOf('new X(dep)', { options: { classPattern: 'x' } as Options })
      }).toThrow(/should NOT have additional properties|must NOT have additional properties/)
    })
  })

  describe('file gate (case 34)', () => {
    it('checks a file whose name only contains `.d.ts`', () => {
      expect(idsOf('new X(f())', { relPath: 'lib/x.d.tsv.ts' })).toEqual(['inlineCall'])
    })

    it.each([
      ['__tests__ folder', { relPath: '__tests__/x.test.ts' }],
      ['*.test.ts', { relPath: 'lib/wiring.test.ts' }],
      ['*.spec.ts', { relPath: 'lib/wiring.spec.ts' }],
      ['__stories__ folder', { relPath: '__stories__/x.ts' }],
      ['declaration file', { relPath: 'types/env.d.ts' }],
      ['declaration .d.mts file', { relPath: 'types/env.d.mts' }],
      ['lib package', { packageDir: 'packages/utils' }],
      ['frontend package', { packageDir: 'apps/client/ui' }],
    ])('skips a %s', (_label, lintOptions: LintOptions) => {
      expect(idsOf('new ServiceOrder(new ServiceEvents(B).forOrders())', lintOptions)).toEqual([])
    })
  })

  it('skips a file with no package on disk', () => {
    const messages = new Linter({ cwd: '/virtual' }).verify(
      `${IMPORTS}new X(f())`,
      {
        files: ['**/*.ts'],
        plugins: { '@wl': { rules: { 'no-inline-constructor-args': noInlineConstructorArgs } } },
        languageOptions: { parser: tsParser },
        rules: { '@wl/no-inline-constructor-args': 'warn' },
      },
      { filename: `/virtual/${BACKEND}/src/lib/wiring.ts` },
    )

    expect(messages).toEqual([])
  })

  it('is a suggestion in the recommended set', () => {
    expect(noInlineConstructorArgs.meta?.type).toBe('suggestion')
    expect(noInlineConstructorArgs.meta?.docs?.recommended).toBe(true)
    expect(noInlineConstructorArgs.meta?.docs?.description).toContain('named reference')
  })

  describe('default espree parser (.js)', () => {
    it('skips built-in globals and checks bound classes', () => {
      const code = "import { X } from './x'\nnew Set(a.map(f))\nnew Map(Object.entries(o))\nnew X(f())\n"

      expect(
        lint(code, { relPath: 'lib/wiring.js', parser: 'espree' }).map((message) => {
          return message.messageId
        }),
      ).toEqual(['inlineCall'])
    })
  })
})
