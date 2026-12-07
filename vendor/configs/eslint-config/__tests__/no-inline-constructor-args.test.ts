import { ESLint } from 'eslint'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import config from '../src/index.js'

const RULE_ID = '@wl/no-inline-constructor-args'

// The rule reads the package type from disk, so the cases need a real backend package inside a workspace.
let root: string
let eslint: ESLint

beforeAll(async () => {
  root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'wl-inline-args-')))
  const apiRoot = path.join(root, 'apps/shop/api')

  mkdirSync(path.join(apiRoot, 'src/services/orders'), { recursive: true })
  writeFileSync(path.join(root, 'pnpm-workspace.yaml'), "packages:\n  - 'apps/*/*'\n")
  writeFileSync(path.join(root, 'package.json'), '{ "name": "fixture", "private": true }\n')
  writeFileSync(path.join(apiRoot, 'package.json'), '{ "name": "shop-api", "private": true }\n')
  writeFileSync(path.join(apiRoot, 'infra-kit.config.ts'), "export default { type: 'backend' }\n")
  eslint = new ESLint({ cwd: root, overrideConfigFile: true, overrideConfig: await config() })
})

afterAll(() => {
  rmSync(root, { recursive: true, force: true })
})

const lint = async (source: string, relPath: string) => {
  const [result] = await eslint.lintText(source, { filePath: path.join(root, relPath) })

  return result!.messages.filter((message) => {
    return message.ruleId === RULE_ID
  })
}

describe('no-inline-constructor-args wiring', () => {
  it('refuses an inline call in the arguments of a bound class at error', async () => {
    const messages = await lint(
      "import { ServiceOrder } from './service-order'\n\nexport const service = new ServiceOrder(createEvents())\n",
      'apps/shop/api/src/services/orders/build.ts',
    )

    expect(messages).toHaveLength(1)
    expect(messages[0]!.severity).toBe(2)
  })

  it('accepts a named dependency', async () => {
    const messages = await lint(
      "import { ServiceOrder } from './service-order'\n\nconst events = createEvents()\n\nexport const service = new ServiceOrder(events)\n",
      'apps/shop/api/src/services/orders/build.ts',
    )

    expect(messages).toHaveLength(0)
  })

  it('leaves a global class alone', async () => {
    const messages = await lint(
      'export const ids = new Set([1, 2].map((id) => id * 2))\n',
      'apps/shop/api/src/services/orders/ids.ts',
    )

    expect(messages).toHaveLength(0)
  })
})
