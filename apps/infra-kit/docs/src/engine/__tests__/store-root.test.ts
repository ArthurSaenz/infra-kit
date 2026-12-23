import { describe, expect, it } from 'vitest'

import { pnpmStoreRoot } from '../store-root.ts'

describe('pnpmStoreRoot', () => {
  it('cuts at the pnpm store segment', () => {
    expect(pnpmStoreRoot('/Users/me/Library/pnpm/store/v11/links/@/nitro/3/abc/node_modules/nitro')).toBe(
      '/Users/me/Library/pnpm/store',
    )
  })

  it('ignores a store dir in the home or repo path that has no v<n> segment after it', () => {
    expect(pnpmStoreRoot('/srv/store/repo/node_modules/.pnpm/store/v10/links/nitro/node_modules/nitro')).toBe(
      '/srv/store/repo/node_modules/.pnpm/store',
    )

    expect(pnpmStoreRoot('/home/store/v1-repo/x')).toBe('/home/store/v1-repo')
  })

  it('takes the last store segment', () => {
    expect(pnpmStoreRoot('/a/store/v3/b/pnpm/store/v11/c/nitro')).toBe('/a/store/v3/b/pnpm/store')
  })

  it('falls back to the parent dir outside a store', () => {
    expect(pnpmStoreRoot('/repo/node_modules/nitro')).toBe('/repo/node_modules')
  })
})
