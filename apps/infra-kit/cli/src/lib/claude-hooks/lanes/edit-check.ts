import type { LaneModule } from '../verdict'
import { runEditPipeline } from './edit-check/pipeline'

/**
 * PostToolUse Edit|Write: format, lint and typecheck the edited file, one report. Open lane: the edit
 * already happened, so a malformed event or a missing path allows.
 */
export const run: LaneModule['run'] = (input, context) => {
  if (!input.ok || !input.event.filePath) return { kind: 'allow' }

  return runEditPipeline(input.event.filePath, { projectDir: context.projectDir })
}
