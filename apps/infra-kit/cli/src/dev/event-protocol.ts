import { Buffer } from 'node:buffer'
import * as fs from 'node:fs'
import { z } from 'zod'

/**
 * What passes between the runner ({@link file://./event-run.ts}) and a backend's process,
 * `src/entry/event-child.ts`: one JSON argument in, one JSON line per message out, on a pipe of its own.
 */
// Not Node's IPC channel. That one sends in the background, so a handler that printed much and then ended its
// process would lose the last lines, the ones that say why. And it gives the app a `process.send` it has not in AWS.
export const REPLY_FD = 3

export const eventStartSchema = z.object({
  /** Pid of the runner; the child ends itself when that process is gone. */
  runnerPid: z.number(),
  /** Send every line the app prints as a `log` message instead of printing it. */
  capturesOutput: z.boolean(),
  tag: z.string(),
  controllersPath: z.string(),
  prefixUrl: z.string(),
  appName: z.string(),
  port: z.number().optional(),
  forwardPort: z.number().optional(),
})

export type EventStart = z.infer<typeof eventStartSchema>

const eventReplySchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('listening'), port: z.number(), routes: z.array(z.string()) }),
  /** The boot failed; the child exits after it. */
  z.object({ type: z.literal('failed'), error: z.object({ name: z.string(), message: z.string() }) }),
  z.object({
    type: z.literal('request'),
    method: z.string(),
    path: z.string(),
    status: z.number(),
    ms: z.number(),
  }),
  z.object({ type: z.literal('log'), level: z.enum(['debug', 'info', 'warn', 'error']), text: z.string() }),
  /** An error escaped a handler's async path; the child keeps serving. */
  z.object({ type: z.literal('fault'), detail: z.string() }),
])

export type EventReply = z.infer<typeof eventReplySchema>

/** One line of the child's pipe, or `undefined` for a line that is no message. */
export const parseReply = (line: string): EventReply | undefined => {
  try {
    return eventReplySchema.safeParse(JSON.parse(line)).data
  } catch {
    return undefined
  }
}

const pause = new Int32Array(new SharedArrayBuffer(4))

/** Write one message and return once the kernel has it, so it survives the end of this process. */
export const writeReply = (reply: EventReply): void => {
  let rest = Buffer.from(`${JSON.stringify(reply)}\n`)

  while (rest.length > 0) {
    try {
      rest = rest.subarray(fs.writeSync(REPLY_FD, rest))
    } catch (error) {
      // The pipe is full: the runner is behind. Any other error means it is gone, and nobody reads the rest.
      if ((error as NodeJS.ErrnoException).code !== 'EAGAIN') return

      Atomics.wait(pause, 0, 0, 5)
    }
  }
}
