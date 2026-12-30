/**
 * Heavy-job slots for this machine: `heavySlots` when set, else a quarter of the cores (at least 1, at most 64 like the schema).
 *
 * @example
 * resolveHeavySlots({}, 10) // => 2
 * resolveHeavySlots({ heavySlots: 6 }, 10) // => 6
 * resolveHeavySlots({}, 2) // => 1
 */
export const resolveHeavySlots = (config: { heavySlots?: number }, cpuCount: number): number => {
  return config.heavySlots ?? Math.min(64, Math.max(1, Math.floor(cpuCount / 4)))
}
