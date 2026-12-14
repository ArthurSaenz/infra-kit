import type { ConfigMigration } from '../types'
import { omitKey } from './omit-key'

const hasRecordShape = (value: unknown): value is Record<string, unknown> => {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export const dropWorktreesOrcaKeyMigration: ConfigMigration = {
  kind: 'drop',
  id: 'drop-worktrees-orca-key',
  note: 'the retired "worktrees.orca" key (Orca now opens one Claude Code tab per worktree, no pane layout)',
  apply: (parsed) => {
    const { worktrees } = parsed

    if (!hasRecordShape(worktrees) || !('orca' in worktrees)) return { changed: false, result: parsed }

    return { changed: true, result: { ...parsed, worktrees: omitKey(worktrees, 'orca') } }
  },
}
