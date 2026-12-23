import { describe, expect, it, vi } from 'vitest'

import type { HeavyStatus } from 'src/lib/heavy-bin'
import { logger } from 'src/lib/logger'

import { heavyStatus } from '../heavy-status'

const STATUS: HeavyStatus = {
  slotCount: 2,
  portBase: 29_100,
  slots: [
    { slot: 0, port: 29_100, state: 'held', pid: 4242, startedAt: 1_000_000, cmd: 'pnpm run build', cwd: '/repo/a' },
    { slot: 1, port: 29_101, state: 'free' },
    { slot: 5, port: 29_105, state: 'foreign' },
  ],
}

describe('aC13: heavy-status', () => {
  it('lists each holder with pid, seconds held, command and cwd, and the JSON payload carries the same', async () => {
    const lines: string[] = []

    vi.spyOn(logger, 'info').mockImplementation((line: unknown) => {
      lines.push(String(line))
    })

    const { structuredContent } = await heavyStatus({
      readStatus: () => {
        return Promise.resolve(STATUS)
      },
      now: () => {
        return 1_090_400
      },
    })

    expect(lines).toContain('  slot 0 (:29100): held pid 4242, held 90s, pnpm run build (/repo/a)')
    expect(lines).toContain('  slot 1 (:29101): free')
    expect(lines).toContain('  slot 5 (:29105): foreign')
    expect(structuredContent.slotCount).toBe(2)

    expect(structuredContent.slots[0]).toMatchObject({
      pid: 4242,
      heldSeconds: 90,
      cmd: 'pnpm run build',
      cwd: '/repo/a',
    })

    expect(structuredContent.slots[1]!.heldSeconds).toBeNull()
  })
})
