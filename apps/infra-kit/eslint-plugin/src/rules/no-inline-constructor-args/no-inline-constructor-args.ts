import type { Rule, Scope, SourceCode } from 'eslint'

import { liesInScope, matchesStoryOrTestFile } from '../../utils/component-file-scope'
import { findPackageRoot } from '../../utils/package-root'
import { resolvePackageType } from '../../utils/package-type-reader'

export interface Options {
  ignoreClasses?: string[]
  allowCalls?: string[]
  allowObjectPropertyCalls?: boolean
  ignore?: string[]
}

/** The ESTree and typescript-eslint node shapes this rule reads; TS nodes are not in `estree` types. */
interface AstNode {
  type: string
  parent?: AstNode | null
  [key: string]: unknown
}

const DEFAULT_ALLOW_CALLS = ['Number', 'String', 'Boolean', 'BigInt']
const DECLARATION_FILE = /\.d\.[cm]?ts$/
const TS_WRAPPERS = new Set(['TSAsExpression', 'TSSatisfiesExpression', 'TSNonNullExpression', 'TSTypeAssertion'])
const CALL_NODES = new Set(['CallExpression', 'NewExpression', 'TaggedTemplateExpression', 'ImportExpression'])
// Their bodies run later, not while the dependency list is built.
const FUNCTION_BOUNDARIES = new Set(['ArrowFunctionExpression', 'FunctionExpression', 'ClassExpression'])
const TYPE_KEYS = new Set(['typeAnnotation', 'typeArguments', 'typeParameters'])

const unwrapTs = (node: AstNode): AstNode => {
  let current = node

  while (TS_WRAPPERS.has(current.type)) {
    current = current.expression as AstNode
  }

  return current
}

const liesInThrow = (node: AstNode): boolean => {
  let parent = node.parent

  while (parent && TS_WRAPPERS.has(parent.type)) {
    parent = parent.parent
  }

  return parent?.type === 'ThrowStatement'
}

const rootIdentifier = (callee: AstNode): AstNode | null => {
  let current = callee

  while (current.type === 'MemberExpression') {
    current = current.object as AstNode
  }

  return current.type === 'Identifier' ? current : null
}

const calleeName = (callee: AstNode): string | null => {
  if (callee.type === 'Identifier') {
    return callee.name as string
  }

  if (callee.type !== 'MemberExpression') {
    return null
  }

  const property = callee.property as AstNode

  if (!callee.computed) {
    return property.name as string
  }

  return typeof property.value === 'string' ? property.value : null
}

const liesInAmbientModule = (node: AstNode): boolean => {
  for (let current = node.parent; current; current = current.parent) {
    if (current.type === 'TSModuleDeclaration' && (current.declare === true || current.kind === 'global')) {
      return true
    }
  }

  return false
}

// Type-only and ambient definitions declare no runtime value, so a global of the same name still wins.
const matchesValueDef = (def: Scope.Definition): boolean => {
  const node = def.node as unknown as AstNode
  const parent = def.parent as unknown as AstNode | null

  if ((def.type as string) === 'Type') {
    return false
  }

  if (parent?.importKind === 'type' || node.importKind === 'type') {
    return false
  }

  return node.declare !== true && parent?.declare !== true && !liesInAmbientModule(node)
}

// typescript-eslint keeps type-only declarations in `scope.set`, so the walk goes on past them.
const hasValueBinding = (sourceCode: SourceCode, node: Rule.Node, name: string): boolean => {
  for (let scope: Scope.Scope | null = sourceCode.getScope(node); scope; scope = scope.upper) {
    if (scope.set.get(name)?.defs.some(matchesValueDef)) {
      return true
    }
  }

  return false
}

const childrenOf = (node: AstNode, visitorKeys: SourceCode.VisitorKeys): AstNode[] => {
  return (visitorKeys[node.type] ?? [])
    .filter((key) => {
      return !TYPE_KEYS.has(key)
    })
    .flatMap((key) => {
      const child = node[key]

      return (Array.isArray(child) ? child : [child]) as Array<AstNode | null | undefined>
    })
    .filter((child): child is AstNode => {
      return typeof child?.type === 'string'
    })
}

const propertyKey = (property: AstNode): string => {
  if (property.type === 'SpreadElement') {
    return '...'
  }

  const key = property.key as AstNode

  if (property.computed) {
    return '[computed]'
  }

  return key.type === 'Identifier' ? (key.name as string) : String(key.value)
}

export const noInlineConstructorArgs: Rule.RuleModule = {
  meta: {
    type: 'suggestion',
    docs: {
      description:
        'Require every argument of `new X(…)` for a class bound in the module to be a named reference, not an inline call or `new`.',
      recommended: true,
      url: 'https://github.com/ArthurSaenz/infra-kit/tree/main/apps/infra-kit/eslint-plugin#no-inline-constructor-args',
    },
    schema: [
      {
        type: 'object',
        properties: {
          ignoreClasses: {
            type: 'array',
            items: { type: 'string' },
            description: 'Regex sources matched against the class name; a match skips the `new`.',
          },
          allowCalls: {
            type: 'array',
            items: { type: 'string' },
            description: 'Bare-identifier callees admitted when all their arguments pass. Replaces the default.',
          },
          allowObjectPropertyCalls: {
            type: 'boolean',
            description: 'Exempts property values of an object-literal argument.',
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
      inlineCall:
        'Argument {{index}} of `new {{className}}(…)` is an inline call. Assign it to a named `const` and pass the name: a composition root lists every dependency by name.',
      inlineNew:
        'Argument {{index}} of `new {{className}}(…)` builds `{{inner}}` inline. Assign it to a named `const` and pass the name: a composition root lists every dependency by name.',
      inlineProperty:
        'Property `{{key}}` of argument {{index}} of `new {{className}}(…)` is built inline. Assign it to a named `const` and pass the name.',
      inlineElement:
        'Element {{element}} of argument {{index}} of `new {{className}}(…)` is built inline. Assign it to a named `const` and pass the name.',
    },
  },

  create(context) {
    const options = (context.options[0] ?? {}) as Options

    // Compiled before the file gates, so a bad pattern fails on every file, not only on backend ones.
    const ignoreClasses = (options.ignoreClasses ?? []).map((source) => {
      try {
        return new RegExp(source)
      } catch (error) {
        throw new Error(`@wl/no-inline-constructor-args: invalid regex in \`ignoreClasses\`: ${String(error)}`)
      }
    })

    const allowCalls = new Set(options.allowCalls ?? DEFAULT_ALLOW_CALLS)
    const allowObjectPropertyCalls = options.allowObjectPropertyCalls === true
    const filename = context.filename.split('\\').join('/')

    if (
      DECLARATION_FILE.test(filename) ||
      matchesStoryOrTestFile(filename) ||
      !liesInScope(filename, [], options.ignore ?? [])
    ) {
      return {}
    }

    const packageRoot = findPackageRoot(filename)

    if (packageRoot === null || resolvePackageType(packageRoot) !== 'backend') {
      return {}
    }

    const { sourceCode } = context
    const { visitorKeys } = sourceCode

    const matchesAllowedCall = (call: AstNode): boolean => {
      const callee = call.callee as AstNode

      return (
        call.type === 'CallExpression' &&
        callee.type === 'Identifier' &&
        allowCalls.has(callee.name as string) &&
        (call.arguments as AstNode[]).every((argument) => {
          return findCall(argument) === null
        })
      )
    }

    /** The first call node reachable from `node` in source order, without entering a function. */
    const findCall = (node: AstNode): AstNode | null => {
      if (FUNCTION_BOUNDARIES.has(node.type)) {
        return null
      }

      if (CALL_NODES.has(node.type)) {
        return matchesAllowedCall(node) ? null : node
      }

      for (const child of childrenOf(node, visitorKeys)) {
        const call = findCall(child)

        if (call !== null) {
          return call
        }
      }

      return null
    }

    const findInProperty = (property: AstNode): AstNode | null => {
      if (property.type === 'SpreadElement' || !allowObjectPropertyCalls) {
        return findCall(property)
      }

      return property.computed ? findCall(property.key as AstNode) : null
    }

    const checkArgument = (argument: AstNode, index: number, className: string): void => {
      const inner = unwrapTs(argument)

      if (inner.type === 'ObjectExpression') {
        const property = (inner.properties as AstNode[]).find((candidate) => {
          return findInProperty(candidate) !== null
        })

        if (property) {
          context.report({
            node: property as unknown as Rule.Node,
            messageId: 'inlineProperty',
            data: { index: String(index), className, key: propertyKey(property) },
          })
        }

        return
      }

      if (inner.type === 'ArrayExpression') {
        const elements = inner.elements as Array<AstNode | null>

        const position = elements.findIndex((element) => {
          return element !== null && findCall(element) !== null
        })

        if (position !== -1) {
          context.report({
            node: elements[position] as unknown as Rule.Node,
            messageId: 'inlineElement',
            data: { index: String(index), className, element: String(position + 1) },
          })
        }

        return
      }

      const call = findCall(argument)

      if (call === null) {
        return
      }

      if (call.type === 'NewExpression') {
        context.report({
          node: argument as unknown as Rule.Node,
          messageId: 'inlineNew',
          data: { index: String(index), className, inner: calleeName(call.callee as AstNode) ?? '…' },
        })

        return
      }

      context.report({
        node: argument as unknown as Rule.Node,
        messageId: 'inlineCall',
        data: { index: String(index), className },
      })
    }

    return {
      NewExpression(node) {
        const newNode = node as unknown as AstNode
        const callee = newNode.callee as AstNode
        const root = rootIdentifier(callee)

        if (root === null || liesInThrow(newNode) || !hasValueBinding(sourceCode, node, root.name as string)) {
          return
        }

        const className = calleeName(callee) ?? (root.name as string)

        if (
          ignoreClasses.some((pattern) => {
            return pattern.test(className)
          })
        ) {
          return
        }

        for (const [position, argument] of (newNode.arguments as AstNode[]).entries()) {
          checkArgument(argument, position + 1, className)
        }
      },
    }
  },
}
