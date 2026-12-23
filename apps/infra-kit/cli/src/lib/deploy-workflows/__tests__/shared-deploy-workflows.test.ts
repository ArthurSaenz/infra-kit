/* eslint-disable no-template-curly-in-string -- the expected YAML holds literal GitHub `${{ }}` expressions */
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import yaml from 'yaml'

import { SHARED_DEPLOY_JOB, SHARED_DEPLOY_OIDC_JOB, SHARED_INSTALL_JOB } from '../render-deploy-workflows'

/**
 * `ik-deploy-service-oidc.yml` is `ik-deploy-service.yml` with another Doppler sign-in. GitHub gives a
 * called workflow no way to share steps with a sibling file, so the two are kept equal by this test: a fix
 * that lands in one file only would leave the repos on the other file deploying the old way.
 */
const WORKFLOWS = path.resolve(import.meta.dirname, '../../../../../../../.github/workflows')

interface Step {
  name: string
  if?: string
  uses?: string
  with?: Record<string, unknown>
}

interface SharedJob {
  name: string
  on: {
    workflow_call: {
      inputs: Record<string, { description?: string; required: boolean; type: string; default?: unknown }>
      secrets: Record<string, unknown>
    }
  }
  permissions: Record<string, string>
  jobs: { deploy: { permissions: Record<string, string>; steps: Step[] } }
}

const load = async (file: string): Promise<SharedJob> => {
  return yaml.parse(await fs.readFile(path.join(WORKFLOWS, file), 'utf8')) as SharedJob
}

const FETCH_STEP = 'Fetch Doppler secrets'

// Absolute, not `git` off PATH (sonarjs/no-os-command-from-path); same choice as the git-flow test.
const GIT = '/usr/bin/git'

const stepNamed = (workflow: SharedJob, name: string): Step => {
  const step = workflow.jobs.deploy.steps.find((candidate) => {
    return candidate.name === name
  })

  if (step === undefined) throw new Error(`no step '${name}'`)

  return step
}

const without = <T extends Record<string, unknown>>(record: T, keys: string[]): Record<string, unknown> => {
  return Object.fromEntries(
    Object.entries(record).filter(([key]) => {
      return !keys.includes(key)
    }),
  )
}

/** The file with every part the sign-in method owns taken out; what is left must not differ. */
const withoutSignIn = (workflow: SharedJob): unknown => {
  const { inputs, secrets } = workflow.on.workflow_call

  const steps = workflow.jobs.deploy.steps.flatMap((step): unknown[] => {
    if (step.name !== FETCH_STEP) return [step]

    return [
      {
        ...without({ ...step }, ['if']),
        with: without(step.with ?? {}, ['doppler-token', 'auth-method', 'doppler-identity-id']),
      },
    ]
  })

  return {
    ...without({ ...workflow }, ['name']),
    on: {
      ...workflow.on,
      workflow_call: {
        ...workflow.on.workflow_call,
        inputs: without(inputs, ['doppler-project', 'doppler-identity-id']),
        secrets: without(secrets, ['doppler-token']),
      },
    },
    jobs: {
      ...workflow.jobs,
      deploy: { ...workflow.jobs.deploy, permissions: without(workflow.jobs.deploy.permissions, ['id-token']), steps },
    },
  }
}

describe('the two shared deploy jobs', () => {
  it('differ only in how they sign in to Doppler', async () => {
    const token = await load('ik-deploy-service.yml')
    const oidc = await load('ik-deploy-service-oidc.yml')

    expect(withoutSignIn(oidc)).toEqual(withoutSignIn(token))
  })

  it('keep id-token: write out of the token job', async () => {
    const token = await load('ik-deploy-service.yml')

    expect(token.permissions).toEqual({})
    expect(token.jobs.deploy.permissions).toEqual({ contents: 'read' })
    expect(stepNamed(token, FETCH_STEP).with).toMatchObject({ 'doppler-token': '${{ secrets.doppler-token }}' })
    expect(stepNamed(token, FETCH_STEP).with).not.toHaveProperty('auth-method')
  })

  it('sign the OIDC job in with the identity and no stored token', async () => {
    const oidc = await load('ik-deploy-service-oidc.yml')
    const { inputs, secrets } = oidc.on.workflow_call

    expect(oidc.jobs.deploy.permissions).toEqual({ contents: 'read', 'id-token': 'write' })
    expect(inputs['doppler-project']).toMatchObject({ required: true })
    expect(inputs['doppler-identity-id']).toMatchObject({ required: false, default: '' })
    expect(secrets).not.toHaveProperty('doppler-token')

    expect(stepNamed(oidc, FETCH_STEP).with).toMatchObject({
      'auth-method': 'oidc',
      'doppler-identity-id': '${{ inputs.doppler-identity-id }}',
      'doppler-project': '${{ inputs.doppler-project }}',
      'doppler-config': '${{ inputs.environment }}',
    })

    // An environment the manifest lists no identity for skips Doppler and deploys on the secrets.
    expect(stepNamed(oidc, FETCH_STEP).if).toBe("inputs.doppler-identity-id != ''")
  })
})

describe('the pinned commit', () => {
  /** Exit code of `git cat-file -e`: 0 when the object exists in this clone. */
  const gitHas = async (object: string): Promise<boolean> => {
    return new Promise((resolve) => {
      execFile(GIT, ['cat-file', '-e', object], { cwd: WORKFLOWS }, (error) => {
        resolve(error === null)
      })
    })
  }

  // A generated caller that names a file the pin does not hold fails every deploy at startup, in the
  // consumer's repo and not here, so the pin is checked against this repo's own history.
  it.each([SHARED_DEPLOY_JOB, SHARED_DEPLOY_OIDC_JOB, SHARED_INSTALL_JOB])('holds %s', async (job) => {
    const [file, sha] = job.replace('ArthurSaenz/infra-kit/', '').split('@')

    expect(
      await gitHas(`${sha}^{commit}`),
      'the pinned commit is in this clone (a shallow clone cannot check it)',
    ).toBe(true)

    expect(await gitHas(`${sha}:${file}`)).toBe(true)
  })
})
