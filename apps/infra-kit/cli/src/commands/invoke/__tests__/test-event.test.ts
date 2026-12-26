import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import type { ServerlessFunction } from 'src/dev/serverless-manifest'
import { StructuredRefusalError } from 'src/lib/errors/structured-refusal-error'

import { resolveTestEvent } from '../test-event'
import type { TestEventOptions } from '../test-event'

const fn = (...events: unknown[]): ServerlessFunction => {
  return { name: 'job', handler: 'dist/job.run', events, timeout: undefined, environment: {} }
}

const SCHEDULE = { schedule: 'rate(1 hour)' }
const SQS = { sqs: { arn: 'arn' } }
const HTTP = { http: { method: 'get', path: 'x' } }

const refusal = (target: ServerlessFunction, options: TestEventOptions = {}): StructuredRefusalError => {
  try {
    resolveTestEvent(target, options)
  } catch (error) {
    expect(error).toBeInstanceOf(StructuredRefusalError)

    return error as StructuredRefusalError
  }

  throw new Error('expected a refusal')
}

let dir = ''

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'invoke-event-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('resolveTestEvent', () => {
  it('generates the EventBridge event for a schedule, also beside sqs', () => {
    for (const target of [fn(SCHEDULE), fn(SQS, SCHEDULE)]) {
      const event = resolveTestEvent(target, {})

      expect(event.source).toEqual({ kind: 'schedule' })
      expect(event.payload).toMatchObject({ source: 'aws.events', 'detail-type': 'Scheduled Event', detail: {} })
    }
  })

  it('sends the literal input of a single schedule', () => {
    const input = { mode: 'full' }

    expect(resolveTestEvent(fn({ schedule: { rate: 'rate(1 hour)', input } }), {})).toEqual({
      source: { kind: 'schedule', input },
      payload: input,
    })
  })

  it.each([
    ['a second schedule', [SCHEDULE, { schedule: { rate: 'rate(1 day)', input: { a: 1 } } }]],
    // eslint-disable-next-line no-template-curly-in-string -- a serverless.yml variable, as written
    ['an unresolved variable', [{ schedule: { rate: 'rate(1 day)', input: { a: '${ssm:/x}' } } }]],
    ['EventBridge Scheduler', [{ schedule: { rate: 'rate(1 day)', method: 'scheduler' } }]],
    ['an input transformer', [{ schedule: { rate: 'rate(1 day)', inputTransformer: {} } }]],
  ])('refuses a schedule input it cannot choose: %s', (_label, events) => {
    expect(refusal(fn(...events)).structuredContent).toMatchObject({ status: 'refused', reason: 'event_required' })
  })

  it('puts the exact --body text into one record', () => {
    const body = '{ "id":  1 }'
    const event = resolveTestEvent(fn(SQS), { body })

    expect(event.source).toEqual({ kind: 'sqs', body })

    expect(event.payload).toMatchObject({
      Records: [{ body, eventSource: 'aws:sqs', attributes: { ApproximateReceiveCount: '1' } }],
    })
  })

  it('refuses sqs with no event and names both options', () => {
    const error = refusal(fn(SQS))

    expect(error.exitCode).toBe(2)
    expect(error.message).toContain('--body')
    expect(error.message).toContain('--event')
  })

  it.each([
    ['http only', fn(HTTP), {}, 'event_required'],
    ['no events', fn(), {}, 'event_required'],
    ['--body without sqs', fn(SCHEDULE), { body: '{}' }, 'body_not_supported'],
    ['--body that is not JSON', fn(SQS), { body: 'x' }, 'invalid_event'],
    ['both options', fn(SQS), { body: '{}', eventFile: 'e.json' }, 'invalid_event'],
  ])('refuses %s', (_label, target, options, reason) => {
    expect(refusal(target, options).structuredContent.reason).toBe(reason)
  })

  it('passes the --event file unchanged for any function', () => {
    const file = join(dir, 'e.json')

    writeFileSync(file, '{"a":[1,null]}')

    expect(resolveTestEvent(fn(HTTP), { eventFile: file })).toEqual({
      source: { kind: 'file', file },
      payload: { a: [1, null] },
    })
  })

  it('names the absolute path of a missing or invalid --event file', () => {
    const file = join(dir, 'e.json')

    expect(refusal(fn(SQS), { eventFile: file }).message).toContain(file)
    writeFileSync(file, '{')
    expect(refusal(fn(SQS), { eventFile: file }).message).toContain(file)
  })
})
