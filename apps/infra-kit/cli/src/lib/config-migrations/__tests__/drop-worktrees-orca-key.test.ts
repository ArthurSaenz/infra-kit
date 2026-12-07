import { describe, expect, it } from 'vitest'

import { dropWorktreesOrcaKeyMigration } from '../migrations/drop-worktrees-orca-key'

const { apply } = dropWorktreesOrcaKeyMigration

describe('drop-worktrees-orca-key', () => {
  it('removes only worktrees.orca, siblings and their order intact', () => {
    const { changed, result } = apply({
      aliasRepo: 'p',
      worktrees: { openInGithubDesktop: false, orca: { layout: 'three-pane' }, openInOrca: true },
    })

    expect(changed).toBe(true)
    expect(Object.keys(result)).toEqual(['aliasRepo', 'worktrees'])
    expect(result.worktrees).toEqual({ openInGithubDesktop: false, openInOrca: true })
    expect(Object.keys(result.worktrees as object)).toEqual(['openInGithubDesktop', 'openInOrca'])
  })

  it('does not mutate the input', () => {
    const parsed = { worktrees: { orca: { layout: 'two-columns' } } }

    apply(parsed)

    expect(parsed.worktrees).toHaveProperty('orca')
  })

  it('returns the same reference and changed:false when the key is absent', () => {
    for (const parsed of [{ worktrees: { openInOrca: true } }, {}, { worktrees: 'x' }]) {
      expect(apply(parsed)).toEqual({ changed: false, result: parsed })
      expect(apply(parsed).result).toBe(parsed)
    }
  })
})
