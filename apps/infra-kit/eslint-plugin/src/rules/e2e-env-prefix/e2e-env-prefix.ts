import type { Rule } from 'eslint'
import type { MemberExpression, Node, ObjectPattern, Property } from 'estree'

import { calleeNames, liesInE2ePackage } from '../../utils/playwright-call'

export interface Options {
  /** Exact names allowed without the prefix, on top of the defaults. */
  allow?: string[]
}

const PREFIX = 'E2E_'

/** Set by the runner and by infra-kit itself, so the suite cannot rename them. */
export const DEFAULT_ALLOWED_ENV = ['CI', 'INFRA_KIT_E2E']

const readsProcessEnv = (node: Node): boolean => {
  return calleeNames(node)?.join('.') === 'process.env'
}

/** The name a member or property key spells out; null for a computed key such as `process.env[name]`. */
const staticKey = (key: Node, computed: boolean): string | null => {
  if (!computed && key.type === 'Identifier') {
    return key.name
  }

  return key.type === 'Literal' && typeof key.value === 'string' ? key.value : null
}

export const e2eEnvPrefix: Rule.RuleModule = {
  meta: {
    type: 'problem',
    docs: {
      description: 'Require the `E2E_` prefix on every environment variable an e2e package uses.',
      recommended: true,
      url: 'https://github.com/ArthurSaenz/infra-kit/tree/main/apps/infra-kit/eslint-plugin#e2e-env-prefix',
    },
    schema: [
      {
        type: 'object',
        properties: {
          allow: {
            type: 'array',
            items: { type: 'string', minLength: 1 },
            uniqueItems: true,
            description: 'Exact names allowed without the prefix, on top of CI and INFRA_KIT_E2E.',
          },
        },
        additionalProperties: false,
      },
    ],
    messages: {
      missingPrefix:
        'Environment variable `{{name}}` has no `E2E_` prefix. An e2e package uses only `E2E_*` variables, so a suite never depends on app config; rename it here and in the env provider.',
    },
  },

  create(context) {
    if (!liesInE2ePackage(context)) {
      return {}
    }

    const options = (context.options[0] ?? {}) as Options
    const allowed = new Set([...DEFAULT_ALLOWED_ENV, ...(options.allow ?? [])])

    const check = (node: Node, name: string | null): void => {
      if (name !== null && !name.startsWith(PREFIX) && !allowed.has(name)) {
        context.report({ node, messageId: 'missingPrefix', data: { name } })
      }
    }

    const checkPattern = (pattern: ObjectPattern): void => {
      for (const property of pattern.properties) {
        if (property.type === 'Property') {
          const { key, computed } = property as Property

          check(key, staticKey(key, computed))
        }
      }
    }

    return {
      MemberExpression(node: MemberExpression) {
        if (readsProcessEnv(node.object)) {
          check(node.property, staticKey(node.property, node.computed))
        }
      },
      VariableDeclarator(node) {
        if (node.id.type === 'ObjectPattern' && node.init && readsProcessEnv(node.init)) {
          checkPattern(node.id)
        }
      },
    }
  },
}
