import tsParser from '@typescript-eslint/parser'
import { RuleTester } from 'eslint'
import { afterAll, describe, it } from 'vitest'

import { dedent } from '../../../test-utils/dedent'
import { noIsFunctionPrefix } from '../no-is-function-prefix'

// Wire ESLint's RuleTester into vitest's lifecycle so each case becomes a real test.
const ruleTesterHooks = RuleTester as unknown as {
  afterAll: typeof afterAll
  describe: typeof describe
  it: typeof it
  itOnly: typeof it.only
}

ruleTesterHooks.afterAll = afterAll
ruleTesterHooks.describe = describe
ruleTesterHooks.it = it
// eslint-disable-next-line test/no-only-tests -- RuleTester requires an `itOnly` hook reference.
ruleTesterHooks.itOnly = it.only

const ruleTester = new RuleTester({
  languageOptions: {
    parser: tsParser,
    parserOptions: { ecmaVersion: 'latest', sourceType: 'module', ecmaFeatures: { jsx: true } },
  },
})

const message = (name: string, expected: string): string => {
  return `Function \`${name}\` starts with \`is\`. The \`is\` prefix names a boolean value, not a function. Rename the function with \`has\`, e.g. \`${expected}\`.`
}

ruleTester.run('no-is-function-prefix', noIsFunctionPrefix, {
  valid: [
    // `is` names a boolean value.
    'const isOpen = true',
    'const isAdmin = user.role === "admin"',
    'let isReady: boolean',
    'const isValid = validate(input)',
    'const isMobile = useMemo(() => width < 768, [width])',
    'const { isLoading } = useQuery()',
    'const config = { isEnabled: true, isDraft }',
    'class Card { isOpen = false }',
    'interface Props { isOpen: boolean }',
    'type Props = { isOpen?: boolean }',
    // A getter reads as a value.
    'class Card { get isOpen() { return this.opened } }',
    'const card = { get isOpen() { return opened } }',
    // `has` is the function prefix.
    'function hasAccess(user) { return user.admin }',
    'const hasAccess = (user) => user.admin',
    'class Card { hasAccess() { return true } }',
    // `is` is a prefix only before a capital.
    'function issue() {}',
    'const isolate = () => {}',
    'function is() {}',
    // A call and an import declare nothing.
    'import { isString } from "lodash"; isString(value)',
    'const result = guards.isString(value)',
    // The base class owns the name of an override.
    'class Card extends Base { override isOpen() { return true } }',
    'class Card extends Base { override isOpen = () => true }',
    // A computed key has no static name.
    'const guards = { [isOpen]: () => true }',
    // A parameter is not a declaration of the function.
    'const filter = (isMatch: (value: string) => boolean) => {}',
    { code: 'function isString(value) { return true }', options: [{ allow: ['isString'] }] },
    { code: 'const guards = { isActive: () => true }', options: [{ allow: ['isActive'] }] },
    {
      code: 'function isString(value) { return true }',
      filename: 'src/lib/guards.ts',
      options: [{ ignore: ['**/lib/**'] }],
    },
    // An ambient declaration describes someone else's code.
    { code: 'export function isString(value: unknown): boolean', filename: 'types/lodash.d.ts' },
  ],
  invalid: [
    {
      code: 'function isString(value) { return typeof value === "string" }',
      errors: [{ message: message('isString', 'hasString'), line: 1, column: 10 }],
    },
    {
      code: 'export function isOpen(): boolean { return true }',
      errors: [{ messageId: 'isFunction', data: { name: 'isOpen', expected: 'hasOpen' } }],
    },
    { code: 'export default function isOpen() {}', errors: [{ messageId: 'isFunction' }] },
    { code: 'async function isReachable() {}', errors: [{ messageId: 'isFunction' }] },
    { code: 'function* isNext() {}', errors: [{ messageId: 'isFunction' }] },
    // A type guard is a function too.
    {
      code: 'const isString = (value: unknown): value is string => typeof value === "string"',
      errors: [{ message: message('isString', 'hasString') }],
    },
    {
      code: 'export const isEmpty = function (list) { return list.length === 0 }',
      errors: [{ messageId: 'isFunction' }],
    },
    { code: 'const isEmpty = (async () => true) as Predicate', errors: [{ messageId: 'isFunction' }] },
    { code: 'const isEmpty = ((list) => true) satisfies Predicate', errors: [{ messageId: 'isFunction' }] },
    { code: 'let isEmpty = () => true', errors: [{ messageId: 'isFunction' }] },
    // The name of a function expression.
    {
      code: 'const check = function isEmpty() {}',
      errors: [{ messageId: 'isFunction', data: { name: 'isEmpty', expected: 'hasEmpty' } }],
    },
    // `useCallback` returns the function it is given.
    { code: 'const isSelected = useCallback((id) => ids.has(id), [ids])', errors: [{ messageId: 'isFunction' }] },
    { code: 'const isSelected = React.useCallback((id) => ids.has(id), [ids])', errors: [{ messageId: 'isFunction' }] },
    // Class members.
    { code: 'class Card { isOpen() { return true } }', errors: [{ message: message('isOpen', 'hasOpen') }] },
    { code: 'class Card { static isCard(value) { return true } }', errors: [{ messageId: 'isFunction' }] },
    { code: 'class Card { #isOpen() { return true } }', errors: [{ messageId: 'isFunction' }] },
    { code: 'class Card { isOpen = () => true }', errors: [{ messageId: 'isFunction' }] },
    { code: 'class Card { isOpen: () => boolean }', errors: [{ messageId: 'isFunction' }] },
    { code: 'abstract class Card { abstract isOpen(): boolean }', errors: [{ messageId: 'isFunction' }] },
    { code: 'abstract class Card { abstract isOpen: () => boolean }', errors: [{ messageId: 'isFunction' }] },
    // An overloaded method is reported once, at its implementation.
    {
      code: dedent`
        class Card {
          isOpen(id: string): boolean
          isOpen(id: number): boolean
          isOpen(id: unknown) { return true }
        }
      `,
      errors: [{ messageId: 'isFunction', line: 4 }],
    },
    {
      code: dedent`
        function isOpen(id: string): boolean
        function isOpen(id: unknown) { return true }
      `,
      errors: [{ messageId: 'isFunction', line: 2 }],
    },
    // Object members.
    { code: 'const guards = { isActive: () => true }', errors: [{ message: message('isActive', 'hasActive') }] },
    { code: 'const guards = { isActive() { return true } }', errors: [{ messageId: 'isFunction' }] },
    { code: 'const guards = { isActive: function () { return true } }', errors: [{ messageId: 'isFunction' }] },
    // Type members that declare a function.
    { code: 'interface Guards { isActive(): boolean }', errors: [{ messageId: 'isFunction' }] },
    { code: 'interface Guards { isActive: (id: string) => boolean }', errors: [{ messageId: 'isFunction' }] },
    { code: 'type Guards = { isActive: () => boolean }', errors: [{ messageId: 'isFunction' }] },
    // `allow` is an exact name, not a prefix.
    { code: 'function isStringLike() {}', options: [{ allow: ['isString'] }], errors: [{ messageId: 'isFunction' }] },
    // Every function in a file is reported.
    {
      code: dedent`
        const isOpen = true
        const isEmpty = () => true
        function isFull() {}
      `,
      errors: [
        { messageId: 'isFunction', line: 2 },
        { messageId: 'isFunction', line: 3 },
      ],
    },
  ],
})
