import { describe, expect, it } from 'vitest'

import type { HeavyStatus } from 'src/lib/heavy-bin'

import { checkHeavySlots } from '../checks/heavy'

const status = (slots: HeavyStatus['slots']): HeavyStatus => {
  return { slotCount: 3, portBase: 29_100, slots }
}

const read = (value: HeavyStatus) => {
  return () => {
    return Promise.resolve(value)
  }
}

describe('checkHeavySlots', () => {
  it('passes with the effective slot count and the port range', async () => {
    const result = await checkHeavySlots({ readStatus: read(status([{ slot: 0, port: 29_100, state: 'free' }])) })

    expect(result).toEqual({ name: 'heavy slots', status: 'pass', message: '3 heavy slots on 127.0.0.1:29100-29102' })
  })

  it('warns, with the lsof command, for a foreign listener on an active slot port', async () => {
    const result = await checkHeavySlots({ readStatus: read(status([{ slot: 1, port: 29_101, state: 'foreign' }])) })

    expect(result.status).toBe('warn')
    expect(result.message).toContain('lsof -nP -iTCP:29101 -sTCP:LISTEN')
  })

  it('names a foreign listener past the active slots but does not warn', async () => {
    const result = await checkHeavySlots({ readStatus: read(status([{ slot: 9, port: 29_109, state: 'foreign' }])) })

    expect(result.status).toBe('pass')
    expect(result.message).toContain(':29109')
  })

  it('skips when the bin cannot be read', async () => {
    const result = await checkHeavySlots({
      readStatus: () => {
        return Promise.reject(new Error('spawn failed'))
      },
    })

    expect(result.status).toBe('skip')
  })
})
