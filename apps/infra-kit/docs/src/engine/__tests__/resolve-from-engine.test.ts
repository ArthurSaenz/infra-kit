import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'

import { resolveFromEngine } from '../resolve-from-engine.ts'

const REPO = path.join(path.sep, 'repo')
const ENGINE_ENTRY = path.join(REPO, 'node_modules/@slip-stream-kit/docs/dist/router.tsx')

const callResolveId = async (id: string, importer: string | undefined, resolved: unknown = { id: '/resolved' }) => {
  const plugin = resolveFromEngine({ repoRoot: REPO, engineEntry: ENGINE_ENTRY })

  const resolve = vi.fn(async () => {
    return resolved
  })

  const hook = plugin.resolveId as (this: unknown, ...args: unknown[]) => Promise<unknown>
  const result = await hook.call({ resolve }, id, importer, { isEntry: false, attributes: {} })

  return { result, resolve }
}

describe('resolveFromEngine', () => {
  it('resolves a bare import from a content page as the engine would', async () => {
    const { result, resolve } = await callResolveId(
      'react/jsx-runtime',
      path.join(REPO, 'apps/y/docs/b.mdx?collection=docs'),
    )

    expect(result).toEqual({ id: '/resolved' })
    expect(resolve).toHaveBeenCalledWith('react/jsx-runtime', ENGINE_ENTRY, expect.objectContaining({ skipSelf: true }))
  })

  it('falls through when the engine cannot resolve the id either', async () => {
    const { result } = await callResolveId('nope', path.join(REPO, 'packages/docs/.source/server.ts'), null)

    expect(result).toBeNull()
  })

  it.each([
    ['an importer under node_modules', 'fumadocs-core', path.join(REPO, 'node_modules/x/index.js')],
    ['an importer outside the repo', 'fumadocs-core', path.join(path.sep, 'store/x/index.js')],
    ['an importer that only shares the repo prefix', 'fumadocs-core', `${REPO}-other/a.ts`],
    ['no importer', 'fumadocs-core', undefined],
    ['a relative id', './a', path.join(REPO, 'a.ts')],
    ['an absolute id', '/a', path.join(REPO, 'a.ts')],
    ['a virtual id', '\0virtual', path.join(REPO, 'a.ts')],
    ['a subpath import', '#docs-route-tree', path.join(REPO, 'a.ts')],
    ['a protocol id', 'node:fs', path.join(REPO, 'a.ts')],
  ])('leaves %s alone', async (_case, id, importer) => {
    const { result, resolve } = await callResolveId(id, importer)

    expect(result).toBeNull()
    expect(resolve).not.toHaveBeenCalled()
  })
})
