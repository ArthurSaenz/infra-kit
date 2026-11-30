import type { EventParse } from './event'
import type { LaneName } from './lane-table'

/**
 * What a lane decides. `deny` is the PreToolUse JSON channel (holds under `bypassPermissions`);
 * `block` is stderr + exit 2; `context` is advice the harness shows the model.
 */
export type Verdict =
  | { kind: 'allow' }
  | { kind: 'deny'; reason: string }
  | { kind: 'block'; reason: string }
  | { kind: 'context'; text: string; hookEventName: string }

export interface LaneContext {
  lane: LaneName
  /** `CLAUDE_PROJECT_DIR`, or `null` when the harness did not set it. */
  projectDir: string | null
}

/**
 * The contract every `lanes/<lane>.ts` module satisfies. The entry loads exactly one with `import()`
 * and calls `run`. A throw is an internal error (exit 70): a closed lane then denies through the
 * launcher, an open lane passes.
 */
export interface LaneModule {
  run: (input: EventParse, context: LaneContext) => Verdict | Promise<Verdict>
}

/** What the entry writes and how it exits. Lib code returns this; only the entry touches `process`. */
export interface HookOutput {
  stdout: string
  stderr: string
  exitCode: 0 | 2
}

/** Version 1 of the closed-lane protocol. Append-only forever: launchers already in repos parse it. */
export const PROTOCOL_VERSION = 1

export type ProtocolDecision = 'allow' | 'deny' | 'block'

export interface ProtocolLine {
  ikHook: typeof PROTOCOL_VERSION
  lane: LaneName
  decision: ProtocolDecision
  reason: string
}

const withNewline = (text: string): string => {
  return text.endsWith('\n') ? text : `${text}\n`
}

/**
 * A closed lane always exits 0 with exactly one protocol line: the launcher, not this process, owns
 * the harness channel, so a crash between here and the launcher can never read as an allow.
 */
export const renderClosed = (lane: LaneName, verdict: Verdict): HookOutput => {
  if (verdict.kind === 'context') throw new Error(`closed lane ${lane} returned a context verdict`)

  const line: ProtocolLine = {
    ikHook: PROTOCOL_VERSION,
    lane,
    decision: verdict.kind,
    reason: verdict.kind === 'allow' ? '' : verdict.reason,
  }

  return { stdout: `${JSON.stringify(line)}\n`, stderr: '', exitCode: 0 }
}

/** An open lane writes the harness output itself and never the protocol line. */
export const renderOpen = (verdict: Verdict): HookOutput => {
  switch (verdict.kind) {
    case 'allow':
      return { stdout: '', stderr: '', exitCode: 0 }
    case 'block':
      return { stdout: '', stderr: withNewline(verdict.reason), exitCode: 2 }
    case 'deny':
      return {
        stdout: JSON.stringify({
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: verdict.reason,
          },
        }),
        stderr: '',
        exitCode: 0,
      }
    case 'context':
      return {
        stdout: JSON.stringify({
          hookSpecificOutput: { hookEventName: verdict.hookEventName, additionalContext: verdict.text },
        }),
        stderr: '',
        exitCode: 0,
      }
  }
}
