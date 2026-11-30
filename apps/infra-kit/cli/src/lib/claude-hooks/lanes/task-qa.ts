import type { LaneModule } from '../verdict'
import { runGate } from './task-qa/gate'

/**
 * TaskCompleted: run `pnpm run qa`, block completion when it fails. Spawned directly by the harness
 * through the pnpm shim, which `exec`s node, so the harness's signals reach the gate's handlers.
 */
export const run: LaneModule['run'] = (input, context) => {
  return runGate(input, { projectDir: context.projectDir, cliVersion: __INFRA_KIT_VERSION__ })
}
