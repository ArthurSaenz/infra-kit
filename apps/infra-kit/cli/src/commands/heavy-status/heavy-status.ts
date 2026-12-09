import { z } from 'zod'

import { readHeavyStatus } from 'src/lib/heavy-bin'
import type { HeavyStatus } from 'src/lib/heavy-bin'
import { logger } from 'src/lib/logger'

export interface HeavyStatusDeps {
  readStatus?: () => Promise<HeavyStatus>
  now?: () => number
}

/**
 * One slot of the pool. `heldSeconds` is derived here from the banner's `startedAt`, so the bin keeps a
 * single timestamp and a reader never has to know whose clock to subtract.
 */
const describeSlots = (status: HeavyStatus, now: number) => {
  return status.slots.map((slot) => {
    return {
      ...slot,
      heldSeconds: slot.startedAt === undefined ? null : Math.max(0, Math.round((now - slot.startedAt) / 1000)),
    }
  })
}

const slotLine = (slot: ReturnType<typeof describeSlots>[number]): string => {
  const holder = slot.state === 'held' ? ` pid ${slot.pid}, held ${slot.heldSeconds}s, ${slot.cmd} (${slot.cwd})` : ''

  return `  slot ${slot.slot} (:${slot.port}): ${slot.state}${holder}`
}

/**
 * Report who holds the machine-wide heavy slots. Read-only: it probes the slot ports through the bin's
 * own `--status`, so it never starts a wrapper and never takes a slot.
 *
 * @example
 * (await heavyStatus()).structuredContent.slotCount // => 3
 */
export const heavyStatus = async (deps: HeavyStatusDeps = {}) => {
  const status = await (deps.readStatus ?? readHeavyStatus)()
  const slots = describeSlots(status, (deps.now ?? Date.now)())

  const held = slots.filter((slot) => {
    return slot.state === 'held'
  }).length

  logger.info(`infra-kit heavy: ${held} of ${status.slotCount} slots held (ports from :${status.portBase})`)
  for (const slot of slots) logger.info(slotLine(slot))

  return { structuredContent: { slotCount: status.slotCount, portBase: status.portBase, slots } }
}

/** The `--json` payload: the bin's slot rows plus `heldSeconds`, null for a slot with no banner. */
export const heavyStatusOutputSchema = {
  slotCount: z
    .number()
    .int()
    .describe('Slots in the pool on this machine (`heavySlots`, else a quarter of the cores).'),
  portBase: z.number().int().describe('First loopback TCP port of the pool.'),
  slots: z.array(
    z.looseObject({
      slot: z.number().int(),
      port: z.number().int(),
      state: z.enum(['free', 'held', 'foreign']),
      heldSeconds: z.number().nullable(),
    }),
  ),
}
