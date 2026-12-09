import { describe, expect, it } from 'vitest'

import { resolveHeavySlots } from 'src/lib/infra-kit-config'

import { defaultSlotCount } from '../ik-heavy.mjs'

// The bin cannot import the CLI (it must run with no build), so its copy of the formula is pinned here
// against the one `ik config` resolves. A drift would size two pools on one machine.
describe('slot count formula', () => {
  it.each([1, 2, 3, 4, 7, 8, 10, 14, 16, 63, 64, 100, 256, 1000, 4096])(
    'matches resolveHeavySlots for %i cores',
    (cores) => {
      expect(defaultSlotCount(cores)).toBe(resolveHeavySlots({}, cores))
    },
  )
})
