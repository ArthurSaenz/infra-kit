import { lsofCommand, readHeavyStatus } from 'src/lib/heavy-bin'
import type { HeavyStatus } from 'src/lib/heavy-bin'

import type { CheckResult } from '../check-result'

const NAME = 'heavy slots'

export interface HeavySlotsDeps {
  readStatus?: () => Promise<HeavyStatus>
}

/**
 * The slot ports are loopback ports any program may have taken. A foreign listener on one of the first
 * `slotCount` ports is a slot no wrapper can ever hold, so the pool is smaller than its count says; one
 * past them changes nothing today and is only named.
 *
 * @example
 * await checkHeavySlots() // => { name: 'heavy slots', status: 'pass', message: '3 heavy slots on 127.0.0.1:29100-29102' }
 */
export const checkHeavySlots = async (deps: HeavySlotsDeps = {}): Promise<CheckResult> => {
  let status: HeavyStatus

  try {
    status = await (deps.readStatus ?? readHeavyStatus)()
  } catch (error) {
    return {
      name: NAME,
      status: 'skip',
      message: `Could not read the slot pool: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`,
    }
  }

  const range = `127.0.0.1:${status.portBase}-${status.portBase + status.slotCount - 1}`

  const foreign = status.slots.filter((slot) => {
    return slot.state === 'foreign'
  })

  if (foreign.length === 0) {
    return { name: NAME, status: 'pass', message: `${status.slotCount} heavy slots on ${range}` }
  }

  const named = foreign
    .map((slot) => {
      return `:${slot.port} (find it: ${lsofCommand(slot.port)})`
    })
    .join(', ')

  const lost = foreign.filter((slot) => {
    return slot.slot < status.slotCount
  }).length

  return lost === 0
    ? {
        name: NAME,
        status: 'pass',
        message: `${status.slotCount} heavy slots on ${range}; a foreign listener past them has no effect: ${named}`,
      }
    : {
        name: NAME,
        status: 'warn',
        message: `${status.slotCount} heavy slots on ${range}, but ${lost} of them are held by a foreign listener and can never be taken: ${named}`,
      }
}
