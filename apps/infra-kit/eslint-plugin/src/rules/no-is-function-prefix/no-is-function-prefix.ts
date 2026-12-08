import type { Rule } from 'eslint'

import { matchesAnyGlob } from '../../utils/path-match'

export interface Options {
  allow?: string[]
  ignore?: string[]
}

/** The ESTree and typescript-eslint node shapes this rule reads; TS nodes are not in `estree` types. */
interface AstNode {
  type: string
  parent?: AstNode | null
  [key: string]: unknown
}

// `issue` and `isolate` are words, not the prefix: the prefix ends where a capital starts the next word.
const IS_PREFIX = /^is[A-Z]/
const DECLARATION_FILE = /\.d\.[cm]?ts$/
const TS_WRAPPERS = new Set(['TSAsExpression', 'TSSatisfiesExpression', 'TSNonNullExpression', 'TSTypeAssertion'])
const FUNCTION_NODES = new Set(['ArrowFunctionExpression', 'FunctionExpression'])
// These return the function they are given, so the variable still holds a function.
const FUNCTION_WRAPPERS = new Set(['useCallback'])

const unwrapTs = (node: AstNode): AstNode => {
  let current = node

  while (TS_WRAPPERS.has(current.type)) {
    current = current.expression as AstNode
  }

  return current
}

const calleeName = (callee: AstNode): string | null => {
  const target = callee.type === 'MemberExpression' ? (callee.property as AstNode) : callee

  return target.type === 'Identifier' ? (target.name as string) : null
}

const hasFunctionValue = (node: AstNode | null | undefined): boolean => {
  if (!node) {
    return false
  }

  const inner = unwrapTs(node)

  if (FUNCTION_NODES.has(inner.type)) {
    return true
  }

  return inner.type === 'CallExpression' && FUNCTION_WRAPPERS.has(calleeName(inner.callee as AstNode) ?? '')
}

const hasFunctionType = (node: AstNode): boolean => {
  const annotation = node.typeAnnotation as AstNode | undefined

  return (annotation?.typeAnnotation as AstNode | undefined)?.type === 'TSFunctionType'
}

/** The key of a class or object member; a computed key has no static name. */
const memberKey = (node: AstNode): AstNode | null => {
  const key = node.key as AstNode

  if (node.computed === true) {
    return null
  }

  return key.type === 'Identifier' || key.type === 'PrivateIdentifier' ? key : null
}

export const noIsFunctionPrefix: Rule.RuleModule = {
  meta: {
    type: 'suggestion',
    docs: {
      description:
        'Forbid the `is` prefix on functions and methods: `is` names a boolean value, a function that returns a boolean starts with `has`.',
      recommended: true,
      url: 'https://github.com/ArthurSaenz/infra-kit/tree/main/apps/infra-kit/eslint-plugin#no-is-function-prefix',
    },
    schema: [
      {
        type: 'object',
        properties: {
          allow: {
            type: 'array',
            items: { type: 'string' },
            description: 'Exact function names that keep the `is` prefix, for a name an external contract owns.',
          },
          ignore: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional globs; the rule is skipped for matching files.',
          },
        },
        additionalProperties: false,
      },
    ],
    messages: {
      isFunction:
        'Function `{{name}}` starts with `is`. The `is` prefix names a boolean value, not a function. Rename the function with `has`, e.g. `{{expected}}`.',
    },
  },

  create(context) {
    const options = (context.options[0] ?? {}) as Options
    const ignore = options.ignore ?? []
    const allow = new Set(options.allow ?? [])
    const filename = context.filename.split('\\').join('/')

    if (DECLARATION_FILE.test(filename) || (ignore.length > 0 && matchesAnyGlob(filename, ignore))) {
      return {}
    }

    const check = (id: AstNode | null | undefined): void => {
      const name = id?.name

      if (typeof name !== 'string' || !IS_PREFIX.test(name) || allow.has(name)) {
        return
      }

      context.report({
        node: id as unknown as Rule.Node,
        messageId: 'isFunction',
        data: { name, expected: `has${name.slice(2)}` },
      })
    }

    const checkNamedFunction = (node: Rule.Node): void => {
      check((node as unknown as AstNode).id as AstNode | null)
    }

    const checkMethod = (node: Rule.Node): void => {
      const method = node as unknown as AstNode

      // An overload signature repeats the name of its implementation, which is reported once.
      const isOverload =
        method.type === 'MethodDefinition' && (method.value as AstNode).type === 'TSEmptyBodyFunctionExpression'

      // The base class owns the name of an `override`.
      if (method.kind === 'method' && method.override !== true && !isOverload) {
        check(memberKey(method))
      }
    }

    const checkClassProperty = (node: Rule.Node): void => {
      const property = node as unknown as AstNode

      if (property.override === true) {
        return
      }

      if (hasFunctionValue(property.value as AstNode | null) || hasFunctionType(property)) {
        check(memberKey(property))
      }
    }

    return {
      FunctionDeclaration: checkNamedFunction,
      FunctionExpression: checkNamedFunction,

      VariableDeclarator(node) {
        const declarator = node as unknown as AstNode
        const id = declarator.id as AstNode

        if (id.type === 'Identifier' && hasFunctionValue(declarator.init as AstNode | null)) {
          check(id)
        }
      },

      MethodDefinition: checkMethod,
      TSAbstractMethodDefinition: checkMethod,
      TSMethodSignature: checkMethod,

      PropertyDefinition: checkClassProperty,
      TSAbstractPropertyDefinition: checkClassProperty,

      TSPropertySignature(node: Rule.Node) {
        const signature = node as unknown as AstNode

        if (hasFunctionType(signature)) {
          check(memberKey(signature))
        }
      },

      // A getter or setter reads as a value, so only `init` properties are functions.
      'ObjectExpression > Property': (node: Rule.Node) => {
        const property = node as unknown as AstNode

        if (property.kind === 'init' && hasFunctionValue(property.value as AstNode)) {
          check(memberKey(property))
        }
      },
    }
  },
}
