import { describe, expect, it } from 'vitest'

import { parseEvent } from '../event'
import { renderClosed, renderOpen } from '../verdict'
import type { Verdict } from '../verdict'

const CLOSED_VERDICTS: Verdict[] = [
  { kind: 'allow' },
  { kind: 'deny', reason: 'no' },
  { kind: 'block', reason: 'Blocked: x' },
]

describe('renderClosed (AC4)', () => {
  it.each(CLOSED_VERDICTS)('prints exactly one protocol line and exits 0 for $kind', (verdict) => {
    const output = renderClosed('bash-deploy', verdict)
    const lines = output.stdout.split('\n')

    expect(output.exitCode).toBe(0)
    expect(output.stderr).toBe('')
    expect(lines).toHaveLength(2)
    expect(lines[1]).toBe('')

    expect(JSON.parse(lines[0]!)).toEqual({
      ikHook: 1,
      lane: 'bash-deploy',
      decision: verdict.kind,
      reason: verdict.kind === 'allow' ? '' : (verdict as { reason: string }).reason,
    })
  })

  it('refuses a context verdict — a closed lane has no advice channel', () => {
    expect(() => {
      return renderClosed('edit-protect', { kind: 'context', text: 'tip', hookEventName: 'PreToolUse' })
    }).toThrow(/closed lane edit-protect/)
  })
})

describe('renderOpen (AC4)', () => {
  it('prints nothing on allow', () => {
    expect(renderOpen({ kind: 'allow' })).toEqual({ stdout: '', stderr: '', exitCode: 0 })
  })

  it('blocks through stderr and exit 2', () => {
    expect(renderOpen({ kind: 'block', reason: 'stop' })).toEqual({ stdout: '', stderr: 'stop\n', exitCode: 2 })
  })

  it('prints one hookSpecificOutput object for context, without the protocol marker', () => {
    const output = renderOpen({ kind: 'context', text: 'use rg', hookEventName: 'PreToolUse' })

    expect(output.exitCode).toBe(0)
    expect(output.stdout).not.toContain('ikHook')

    expect(JSON.parse(output.stdout)).toEqual({
      hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: 'use rg' },
    })
  })

  it('denies through the PreToolUse JSON channel', () => {
    expect(JSON.parse(renderOpen({ kind: 'deny', reason: 'r' }).stdout)).toEqual({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'r' },
    })
  })
})

describe('parseEvent', () => {
  it('reads the fields the lanes use', () => {
    const parsed = parseEvent(
      JSON.stringify({
        tool_name: 'Edit',
        tool_input: { file_path: '/a', command: 'ls' },
        message: 'm',
        agent_type: 'executor',
        agent_transcript_path: '/t.jsonl',
        stop_hook_active: true,
      }),
    )

    expect(parsed).toMatchObject({
      ok: true,
      event: {
        toolName: 'Edit',
        filePath: '/a',
        command: 'ls',
        message: 'm',
        agentType: 'executor',
        agentTranscriptPath: '/t.jsonl',
        stopHookActive: true,
      },
    })
  })

  it('reads non-string fields as empty', () => {
    expect(parseEvent(JSON.stringify({ tool_name: 7, tool_input: 'x' }))).toMatchObject({
      ok: true,
      event: { toolName: '', toolInput: {}, command: '', filePath: '' },
    })
  })

  it.each(['', 'not json', 'null', '[]', '"s"'])('returns a problem, never throws, for %j', (text) => {
    expect(parseEvent(text)).toMatchObject({ ok: false })
  })
})
