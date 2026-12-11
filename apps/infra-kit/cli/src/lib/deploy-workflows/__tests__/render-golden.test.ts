import type { DeployConfig } from '@slip-stream-kit/config/internal'
import fs from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

import packageJson from '../../../../package.json' with { type: 'json' }
import { renderDeployWorkflows } from '../render-deploy-workflows'

/**
 * The fixtures were written by the renderer as it stood before Doppler OIDC landed, from manifests shaped
 * like the consumers', so they stand for what those repos have on disk. A release moves the pin and the
 * version on every line that carries them, so both are masked; any other difference is a change to a
 * consumer's live deploy.
 */
const FIXTURES = path.join(import.meta.dirname, '__fixtures__', 'golden')

/** Read, never snapshotted: `vitest -u` must not be able to rewrite what the consumers had. */
const fixture = async (name: string): Promise<string> => {
  return fs.readFile(path.join(FIXTURES, name), 'utf8')
}

const AWS_SECRET_LINE = /^ {6}aws-(?:access-key-id|secret-access-key|region): .*\n/gm

const masked = (content: string): string => {
  return content
    .replaceAll(/@[0-9a-f]{40}$/gm, '@<sha>')
    .replaceAll(`infra-kit-version: ${packageJson.version}`, 'infra-kit-version: <version>')
}

/** Shaped like hulyo: AWS keys from GitHub secrets, a local-workflow service, terraform, the v1 file names. */
const AWS_SECRETS: DeployConfig = {
  project: 'hulyo',
  environments: ['dev', 'arthur', 'stage', 'prod'],
  services: {
    'client-be': { deploy: 'apps/client/api/deploy.ts' },
    'client-fe': { runner: 'macos-15', deploy: 'apps/client/ui/deploy.ts' },
    'docs-fe': { skipEnvs: ['stage', 'prod'] },
    grafana: { envs: ['prod'], workflow: '_deploy-grafana-jobs.yml' },
  },
  terraform: ['_terraform-infrastructure-jobs.yml'],
  preDeploy: ['_publish-observability-extension-jobs.yml'],
  notifySuccess: '_notify-success-jobs.yml',
  extraEnv: ['MONITORING_IP'],
  deployTimeoutMinutes: 60,
  replaceV1: true,
}

/** Shaped like nomadream: the environment from Doppler, signed in with the `<env>_DOPPLER_TOKEN` secret. */
const DOPPLER_TOKEN: DeployConfig = {
  environments: ['dev', 'prod'],
  services: {
    'db-migrate': { runsBefore: ['client-be'] },
    'client-be': {},
    'client-fe': {},
  },
  doppler: { project: 'nomadream' },
}

const KINDS = ['all', 'selected'] as const

describe('renderDeployWorkflows against the pre-OIDC output', () => {
  it.each(KINDS)('leaves a repo without Doppler byte-identical (%s)', async (kind) => {
    const workflow = renderDeployWorkflows(AWS_SECRETS)[KINDS.indexOf(kind)]!

    expect(masked(workflow.content)).toBe(await fixture(`aws-secrets.${kind}.txt`))
  })

  it.each(KINDS)('adds only the aws-* secrets to a Doppler token repo (%s)', async (kind) => {
    const { content } = renderDeployWorkflows(DOPPLER_TOKEN)[KINDS.indexOf(kind)]!
    const sharedDeployJobs = content.match(/ik-deploy-service\.yml@/g)?.length ?? 0

    expect(masked(content.replaceAll(AWS_SECRET_LINE, ''))).toBe(await fixture(`doppler-token.${kind}.txt`))
    expect(content.match(AWS_SECRET_LINE)).toHaveLength(sharedDeployJobs * 3)
    expect(content).not.toContain('id-token')
  })
})
