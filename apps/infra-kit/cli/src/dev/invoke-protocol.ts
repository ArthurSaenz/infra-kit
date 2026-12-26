import { z } from 'zod'

/**
 * The messages between `ik invoke` and its child, `src/entry/invoke-child.ts`. A handler shares the child's
 * IPC channel and may call `process.send` itself, so each message is tagged and both sides ignore the rest.
 */
export const INVOKE_SOURCE = 'infra-kit:invoke'

const source = z.literal(INVOKE_SOURCE)

export const invokeRequestSchema = z.object({
  source,
  type: z.literal('run'),
  /** Absolute path of the compiled handler module. */
  modulePath: z.string(),
  exportName: z.string(),
  functionName: z.string(),
  timeoutMs: z.number(),
  event: z.unknown(),
})

export type InvokeRequest = z.infer<typeof invokeRequestSchema>

export const invokeReplySchema = z.discriminatedUnion('type', [
  /** The module is loaded and the handler is about to run. */
  z.object({ source, type: z.literal('invoking') }),
  /** `json` is the return value as JSON text; `undefined` travels as `null`. */
  z.object({ source, type: z.literal('returned'), json: z.string() }),
  z.object({ source, type: z.literal('failed'), error: z.object({ name: z.string(), message: z.string() }) }),
])

export type InvokeReply = z.infer<typeof invokeReplySchema>
