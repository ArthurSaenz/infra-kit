import { tightenTokenStoreModes } from 'src/lib/env-tokens'

import type { InitEntry } from '../init-report'

/**
 * Doctor's `tokens.json perms` row, repaired: the store holds live credentials, and anything other
 * than `env-token-set` that touched it (an editor, a `cp -r`) can leave it world-readable.
 */
export const tightenTokenStorePerms = async (): Promise<InitEntry> => {
  const tightened = await tightenTokenStoreModes()

  if (tightened === null) {
    return { step: 'token-perms', outcome: 'skipped', message: 'No token store to protect', level: 'debug' }
  }

  if (tightened.length === 0) {
    return { step: 'token-perms', outcome: 'unchanged', message: 'Token store is 0600 (0700 dirs)', level: 'debug' }
  }

  return {
    step: 'token-perms',
    outcome: 'written',
    message: `Tightened the token store to 0600 (0700 dirs): ${tightened.join('; ')}`,
    level: 'info',
  }
}
