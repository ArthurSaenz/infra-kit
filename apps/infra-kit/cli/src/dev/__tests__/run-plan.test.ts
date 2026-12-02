import * as fs from 'node:fs'
import * as path from 'node:path'
import process from 'node:process'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { resolveRunPlan } from 'src/dev/run-plan'
import type { RunPlanContext } from 'src/dev/run-plan'

import { createTempTracker, makeMonorepo, restoreEnv, snapshotEnv } from './fixtures'

/** A serverless.yml whose only function is queue-driven: no `http` event. */
const QUEUE_ONLY_YML = [
  'service: q',
  'functions:',
  '  job:',
  '    handler: dist/handler.job',
  '    events:',
  '      - sqs: arn:q',
  '',
].join('\n')

const temp = createTempTracker()
let envSnapshot: NodeJS.ProcessEnv

beforeEach(() => {
  envSnapshot = snapshotEnv()
  delete process.env.PORT
  delete process.env.WEBY_PORT
  delete process.env.CLASSIC_PORT
})

afterEach(() => {
  restoreEnv(envSnapshot)
  temp.cleanup()
})

const context = (monorepoRoot: string): RunPlanContext => {
  return { options: {}, monorepoRoot, log: () => {} }
}

const names = (apps: Array<{ name: string }>): string[] => {
  return apps
    .map((a) => {
      return a.name
    })
    .sort()
}

describe('resolveRunPlan — backend runtimes', () => {
  it('refuses a mixed package with http events once, names it, and leaves it out of the launch set', async () => {
    // `makeMonorepo` writes a serverless.yml with one `http` event, so `mixy` is mixed WITH http events.
    const root = temp.register(
      makeMonorepo([{ name: 'mixy', packageName: 'mixy-api', web: true }, { name: 'classic' }]),
    )

    const plan = await resolveRunPlan(context(root), null)

    expect(names(plan.apps)).toEqual(['classic'])
    expect(plan.refused).toHaveLength(1)
    expect(plan.refused[0]!.app.name).toBe('mixy')
    expect(plan.refused[0]!.reason).toContain('mixy-api')
    expect(plan.refused[0]!.reason).toContain('one local server per package')
  })

  it('launches web and mixed (no http events) packages unprefixed and event packages under /api/v1', async () => {
    const root = temp.register(
      makeMonorepo([{ name: 'weby', web: true, serverless: false }, { name: 'mixy', web: true }, { name: 'classic' }]),
    )

    fs.writeFileSync(path.join(root, 'apps', 'mixy', 'api', 'serverless.yml'), QUEUE_ONLY_YML)

    const plan = await resolveRunPlan(context(root), null)

    const byName = new Map(
      plan.apps.map((a) => {
        return [a.name, a]
      }),
    )

    expect(plan.refused).toEqual([])
    expect(byName.get('weby')).toMatchObject({ runtime: 'web', prefixUrl: '' })
    expect(byName.get('mixy')).toMatchObject({ runtime: 'mixed', prefixUrl: '' })
    expect(byName.get('classic')).toMatchObject({ runtime: 'event', prefixUrl: '/api/v1' })
  })

  it('gives a web app {APP}_PORT first, then PORT only in a single-app run', async () => {
    const root = temp.register(makeMonorepo([{ name: 'weby', web: true, serverless: false }, { name: 'classic' }]))

    process.env.PORT = '7000'

    const single = await resolveRunPlan(context(root), ['weby'])

    expect(single.apps[0]).toMatchObject({ name: 'weby', preferredPort: 7000 })

    const multi = await resolveRunPlan(context(root), null)

    expect(
      multi.apps.find((a) => {
        return a.name === 'weby'
      })?.preferredPort,
    ).toBeUndefined()

    process.env.WEBY_PORT = '7100'

    const scoped = await resolveRunPlan(context(root), null)

    expect(
      scoped.apps.find((a) => {
        return a.name === 'weby'
      })?.preferredPort,
    ).toBe(7100)
  })
})
