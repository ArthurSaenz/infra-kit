import type { LaneModule } from 'src/lib/claude-hooks/verdict'

// Swapped in for a real lane by an esbuild plugin in `ik-hook.test.ts`: a lane that throws is the only
// way to reach the entry's internal-error branch without a test switch in the shipped bin.
export const run: LaneModule['run'] = () => {
  throw new Error('fixture lane threw')
}
