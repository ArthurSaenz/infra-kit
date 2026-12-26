import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'

import type { ServerlessFunction } from 'src/dev/serverless-manifest'

import { invokeRefusal } from './invoke-refusal'

export interface TestEventOptions {
  /** Text of `--body`: the body of one SQS record. */
  body?: string
  /** Path of `--event`: a JSON file passed to the handler as it is. */
  eventFile?: string
}

export interface TestEvent {
  /** What the preview shows: where the event came from, and the part the user typed. */
  source: { kind: 'schedule'; input?: unknown } | { kind: 'sqs'; body: string } | { kind: 'file'; file: string }
  payload: unknown
}

const ACCOUNT = '000000000000'

const region = (): string => {
  return process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION ?? 'us-east-1'
}

/** The definitions of one event type, e.g. every `schedule` of the function. */
const eventsOf = (fn: ServerlessFunction, type: string): unknown[] => {
  return fn.events.flatMap((event) => {
    return typeof event === 'object' && event !== null && type in event
      ? [(event as Record<string, unknown>)[type]]
      : []
  })
}

const buildScheduleEvent = (functionName: string): unknown => {
  return {
    version: '0',
    id: randomUUID(),
    'detail-type': 'Scheduled Event',
    source: 'aws.events',
    account: ACCOUNT,
    time: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    region: region(),
    resources: [`arn:aws:events:${region()}:${ACCOUNT}:rule/${functionName}`],
    detail: {},
  }
}

const buildSqsEvent = (functionName: string, body: string): unknown => {
  const now = String(Date.now())

  return {
    Records: [
      {
        messageId: randomUUID(),
        receiptHandle: `local-${randomUUID()}`,
        body,
        attributes: {
          ApproximateReceiveCount: '1',
          SentTimestamp: now,
          SenderId: ACCOUNT,
          ApproximateFirstReceiveTimestamp: now,
        },
        messageAttributes: {},
        // eslint-disable-next-line sonarjs/hashing -- the SQS record format defines this field as MD5
        md5OfBody: createHash('md5').update(body).digest('hex'),
        eventSource: 'aws:sqs',
        eventSourceARN: `arn:aws:sqs:${region()}:${ACCOUNT}:${functionName}`,
        awsRegion: region(),
      },
    ],
  }
}

const parseJson = (text: string, label: string): unknown => {
  try {
    return JSON.parse(text)
  } catch (error) {
    throw invokeRefusal('invalid_event', `${label} is not valid JSON: ${(error as Error).message}`, 'pass valid JSON')
  }
}

const readEventFile = (eventFile: string): TestEvent => {
  const file = path.resolve(process.cwd(), eventFile)

  let text: string

  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (error) {
    throw invokeRefusal('invalid_event', `cannot read ${file}: ${(error as Error).message}`, 'pass an existing file')
  }

  return { source: { kind: 'file', file }, payload: parseJson(text, file) }
}

/** The keys that make a schedule send something other than the standard EventBridge event. */
const INPUT_KEYS = ['input', 'inputPath', 'inputTransformer']

const hasOwnInput = (schedule: unknown): schedule is Record<string, unknown> => {
  return (
    typeof schedule === 'object' &&
    schedule !== null &&
    // EventBridge Scheduler, unlike a rule, sends its own event shape.
    (('method' in schedule && schedule.method === 'scheduler') ||
      INPUT_KEYS.some((key) => {
        return key in schedule
      }))
  )
}

/** The event a function's schedule sends: its literal `input` when it has one, as in AWS, else the standard event. */
const resolveScheduleEvent = (fn: ServerlessFunction, schedules: unknown[]): TestEvent => {
  const withInput = schedules.filter(hasOwnInput)

  if (withInput.length === 0) return { source: { kind: 'schedule' }, payload: buildScheduleEvent(fn.name) }

  const input = withInput[0]?.input
  const isLiteral = typeof input === 'object' && input !== null && !JSON.stringify(input).includes('${')

  if (schedules.length === 1 && isLiteral) return { source: { kind: 'schedule', input }, payload: input }

  throw invokeRefusal(
    'event_required',
    `the schedule of "${fn.name}" sends its own event, and the CLI cannot reproduce it`,
    'pass the event with --event <file>',
  )
}

/** Choose the event for one run, or refuse. Nothing here loads the handler. */
export const resolveTestEvent = (fn: ServerlessFunction, options: TestEventOptions): TestEvent => {
  const { body, eventFile } = options

  if (body !== undefined && eventFile !== undefined) {
    throw invokeRefusal('invalid_event', '--body and --event exclude each other', 'pass only one of them')
  }

  if (eventFile !== undefined) return readEventFile(eventFile)

  const hasSqs = eventsOf(fn, 'sqs').length > 0

  if (body !== undefined) {
    if (!hasSqs) {
      throw invokeRefusal(
        'body_not_supported',
        `"${fn.name}" has no sqs event, so --body has no meaning for it`,
        'pass a whole event with --event <file>',
      )
    }

    parseJson(body, '--body')

    return { source: { kind: 'sqs', body }, payload: buildSqsEvent(fn.name, body) }
  }

  const schedules = eventsOf(fn, 'schedule')

  if (schedules.length > 0) return resolveScheduleEvent(fn, schedules)

  throw invokeRefusal(
    'event_required',
    hasSqs ? `"${fn.name}" reads an SQS queue and needs a message` : `the CLI cannot make an event for "${fn.name}"`,
    hasSqs ? "pass --body '<json>' for one message, or --event <file>" : 'pass the event with --event <file>',
  )
}
