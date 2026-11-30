/** The fields the lanes read from a Claude Code hook event. Missing or non-string fields read as `''`. */
export interface HookEvent {
  toolName: string
  toolInput: Record<string, unknown>
  command: string
  filePath: string
  message: string
  taskSubject: string
  raw: Record<string, unknown>
}

/**
 * A parse failure is a value, not a throw: each lane owns its own direction on a malformed event (the
 * deploy lane denies with its own reason, the advisory lanes allow), so the entry cannot pick one.
 */
export type EventParse = { ok: true; event: HookEvent } | { ok: false; problem: string }

const isRecord = (value: unknown): value is Record<string, unknown> => {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const stringField = (record: Record<string, unknown>, key: string): string => {
  const value = record[key]

  return typeof value === 'string' ? value : ''
}

export const parseEvent = (text: string): EventParse => {
  let data: unknown

  try {
    data = JSON.parse(text)
  } catch (error) {
    return { ok: false, problem: `unparseable hook input: ${(error as Error).message}` }
  }

  if (!isRecord(data)) return { ok: false, problem: 'hook input is not a JSON object' }

  const toolInput = isRecord(data.tool_input) ? data.tool_input : {}

  return {
    ok: true,
    event: {
      toolName: stringField(data, 'tool_name'),
      toolInput,
      command: stringField(toolInput, 'command'),
      filePath: stringField(toolInput, 'file_path'),
      message: stringField(data, 'message'),
      taskSubject: stringField(data, 'task_subject'),
      raw: data,
    },
  }
}
