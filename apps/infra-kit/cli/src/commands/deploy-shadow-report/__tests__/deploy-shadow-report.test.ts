import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { dopplerBody, startDopplerTestServer } from 'src/integrations/doppler/http/__tests__/doppler-test-server'
import type { DopplerTestServer } from 'src/integrations/doppler/http/__tests__/doppler-test-server'
import { jsonOutput } from 'src/lib/json-output'

import { deployShadowReport } from '../deploy-shadow-report'

const SECRETS = {
  token: 'dp.st.arthur.TOKEN-VALUE-4d2e',
  awsKey: 'AKIA-SHARED-VALUE-11aa',
  dopplerSecret: 'DOPPLER-ONLY-VALUE-22bb',
  legacySecret: 'LEGACY-ONLY-VALUE-33cc',
  multiline: 'PEM-LINE-ONE-44dd\nPEM-LINE-TWO-55ee',
  percent: 'pct%41VALUE-66ff',
  quoted: 'quo"ted-VALUE-77ab',
  extra: '10.20.30.40-VALUE-88cd',
}

const fragments = Object.values(SECRETS).flatMap((value) => {
  return value.split('\n')
})

let server: DopplerTestServer | undefined
let directory: string
let summary: string
let logged: string[]

const log = (line: string) => {
  logged.push(line)
}

const withoutMaskLines = (): string => {
  return logged
    .filter((line) => {
      return !line.startsWith('::add-mask::')
    })
    .join('\n')
}

beforeEach(async () => {
  logged = []
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ik-shadow-'))
  summary = path.join(directory, 'summary.md')
})

afterEach(async () => {
  await server?.close()
  server = undefined
  await fs.rm(directory, { recursive: true, force: true })
})

const doppler = {
  DOPPLER_PROJECT: 'hulyo',
  DOPPLER_CONFIG: 'arthur',
  DOPPLER_ENVIRONMENT: 'arthur',
  AWS_ACCESS_KEY_ID: SECRETS.awsKey,
  AWS_SECRET_ACCESS_KEY: SECRETS.dopplerSecret,
  SERVERLESS_ACCESS_KEY: SECRETS.multiline,
  SLACK_TOKEN: SECRETS.percent,
  VITE_API_KEY: SECRETS.quoted,
  MONITORING_IP: SECRETS.extra,
}

const env = () => {
  return {
    DOPPLER_TOKEN: SECRETS.token,
    LEGACY_AWS_ACCESS_KEY_ID: SECRETS.awsKey,
    LEGACY_AWS_SECRET_ACCESS_KEY: SECRETS.legacySecret,
    LEGACY_AWS_REGION: 'eu-west-1',
    LEGACY_SERVERLESS_ACCESS_KEY: SECRETS.multiline,
    INFRA_KIT_EXTRA_ENV: `MONITORING_IP=${SECRETS.extra}\nnot a pair\n`,
    GITHUB_STEP_SUMMARY: summary,
  }
}

describe('deployShadowReport', () => {
  it('reports each watched key, to the log and to the job summary', async () => {
    server = await startDopplerTestServer({ status: 200, body: dopplerBody(doppler) })

    const { structuredContent } = await deployShadowReport({
      project: 'hulyo',
      config: 'arthur',
      env: env(),
      apiBase: server.url,
      log,
    })

    expect(structuredContent).toEqual({
      status: 'compared',
      ok: true,
      project: 'hulyo',
      config: 'arthur',
      rows: [
        { key: 'AWS_ACCESS_KEY_ID', status: 'same', source: 'both', winner: 'github-secrets' },
        { key: 'AWS_SECRET_ACCESS_KEY', status: 'different', source: 'both', winner: 'github-secrets' },
        { key: 'AWS_REGION', status: 'doppler-missing', source: 'github-secrets', winner: 'github-secrets' },
        { key: 'SERVERLESS_ACCESS_KEY', status: 'same', source: 'both', winner: 'github-secrets' },
        { key: 'SLACK_TOKEN', status: 'legacy-missing', source: 'doppler', winner: 'doppler' },
        { key: 'SLACK_CHANNEL', status: 'doppler-missing', source: 'none', winner: 'none', note: 'legacy empty too' },
        { key: 'MONITORING_IP', status: 'same', source: 'both', winner: 'github-secrets' },
      ],
      unwatched: [],
      vite: ['VITE_API_KEY'],
    })

    const written = await fs.readFile(summary, 'utf-8')

    expect(written).toContain('### Doppler shadow report: hulyo / arthur')
    expect(written).toContain('7 job-level keys compared.')
    expect(withoutMaskLines()).toContain(written.trimEnd())
  })

  it('masks every value before the first report line, and prints none', async () => {
    server = await startDopplerTestServer({ status: 200, body: dopplerBody(doppler) })

    await deployShadowReport({ project: 'hulyo', config: 'arthur', env: env(), apiBase: server.url, log })

    const firstReportLine = logged.findIndex((line) => {
      return !line.startsWith('::add-mask::')
    })

    expect(firstReportLine).toBeGreaterThan(0)
    expect(logged.slice(firstReportLine).join('\n')).not.toContain('::add-mask::')

    const masks = logged.slice(0, firstReportLine)

    expect(masks).toContain(`::add-mask::${SECRETS.dopplerSecret}`)
    expect(masks).toContain(`::add-mask::${SECRETS.token}`)
    expect(masks).toContain(`::add-mask::${SECRETS.legacySecret}`)
    expect(masks).toContain('::add-mask::PEM-LINE-TWO-55ee')
    expect(masks).toContain('::add-mask::pct%2541VALUE-66ff')
    expect(masks).toContain(`::add-mask::${SECRETS.extra}`)
    expect(masks).not.toContain('::add-mask::hulyo')
    expect(masks).not.toContain('::add-mask::arthur')

    const visible = `${withoutMaskLines()}\n${await fs.readFile(summary, 'utf-8')}`

    for (const fragment of fragments) expect(visible).not.toContain(fragment)

    expect(visible).toContain('hulyo / arthur')
  })

  it('keeps the config name readable when a value equals it', async () => {
    server = await startDopplerTestServer({ status: 200, body: dopplerBody({ ...doppler, STAGE: 'arthur' }) })

    await deployShadowReport({ project: 'hulyo', config: 'arthur', env: env(), apiBase: server.url, log })

    expect(logged).not.toContain('::add-mask::arthur')
  })

  it('writes the masks and the report to stderr under --json, leaving stdout to the document', async () => {
    server = await startDopplerTestServer({ status: 200, body: dopplerBody(doppler) })

    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true)

    jsonOutput.enabled = true

    try {
      await deployShadowReport({ project: 'hulyo', config: 'arthur', env: env(), apiBase: server.url })

      expect(stdout).not.toHaveBeenCalled()
      expect(stderr.mock.calls.flat().join('')).toContain('### Doppler shadow report: hulyo / arthur')
    } finally {
      jsonOutput.enabled = false
      stdout.mockRestore()
      stderr.mockRestore()
    }
  })

  it('fails without comparing when the token reads another config', async () => {
    server = await startDopplerTestServer({
      status: 200,
      body: dopplerBody({ ...doppler, DOPPLER_CONFIG: 'dev', STAGE: 'dev' }),
    })

    const { structuredContent } = await deployShadowReport({
      project: 'hulyo',
      config: 'arthur',
      env: env(),
      apiBase: server.url,
      log,
    })

    expect(structuredContent).toMatchObject({ status: 'config-mismatch', ok: false, config: 'dev', rows: [] })
    expect(logged).not.toContain('::add-mask::dev')

    const written = await fs.readFile(summary, 'utf-8')

    expect(written).toContain('config-mismatch')
    expect(written).not.toContain('| Key |')
  })

  it('signs in with OIDC when an identity is set, and masks both tokens first', async () => {
    const idToken = 'eyJ.GITHUB-ID-TOKEN-3c4d.sig'
    const shortLived = 'dp.said.SHORT-LIVED-5e6f'

    server = await startDopplerTestServer((request) => {
      if (request.path === '/idtoken') return { status: 200, body: JSON.stringify({ value: idToken }) }
      if (request.path === '/v3/auth/oidc') return { status: 200, body: JSON.stringify({ token: shortLived }) }

      return { status: 200, body: dopplerBody(doppler) }
    })

    const { structuredContent } = await deployShadowReport({
      project: 'hulyo',
      config: 'arthur',
      env: {
        ...env(),
        DOPPLER_TOKEN: undefined,
        DOPPLER_IDENTITY_ID: 'identity-uuid',
        ACTIONS_ID_TOKEN_REQUEST_URL: `${server.url}/idtoken`,
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'RUNNER-REQUEST-TOKEN-1a2b',
      },
      apiBase: server.url,
      log,
    })

    expect(structuredContent).toMatchObject({ status: 'compared', ok: true, config: 'arthur' })

    expect(
      server.requests.map((request) => {
        return `${request.method} ${request.path}`
      }),
    ).toEqual(['GET /idtoken', 'POST /v3/auth/oidc', 'GET /v3/configs/config/secrets?project=hulyo&config=arthur'])

    expect(JSON.parse(server.requests[1]!.body)).toEqual({ identity: 'identity-uuid', token: idToken })

    const firstReportLine = logged.findIndex((line) => {
      return !line.startsWith('::add-mask::')
    })

    expect(logged.indexOf(`::add-mask::${idToken}`)).toBeGreaterThanOrEqual(0)
    expect(logged.indexOf(`::add-mask::${idToken}`)).toBeLessThan(logged.indexOf(`::add-mask::${shortLived}`))
    expect(logged.indexOf(`::add-mask::${shortLived}`)).toBeLessThan(firstReportLine)
    expect(withoutMaskLines()).not.toContain('GITHUB-ID-TOKEN-3c4d')
    expect(withoutMaskLines()).not.toContain('SHORT-LIVED-5e6f')
  })

  it('refuses two credentials at once, before any request', async () => {
    server = await startDopplerTestServer({ status: 200, body: dopplerBody(doppler) })

    await expect(
      deployShadowReport({
        project: 'hulyo',
        config: 'arthur',
        env: { ...env(), DOPPLER_IDENTITY_ID: 'identity-uuid' },
        apiBase: server.url,
        log,
      }),
    ).rejects.toThrow(/two credentials/)

    expect(server.requests).toHaveLength(0)
  })

  it('refuses to run without a token, before any request', async () => {
    server = await startDopplerTestServer({ status: 200, body: dopplerBody(doppler) })

    await expect(
      deployShadowReport({
        project: 'hulyo',
        config: 'arthur',
        env: { ...env(), DOPPLER_TOKEN: '' },
        apiBase: server.url,
        log,
      }),
    ).rejects.toThrow(/no token/)

    expect(server.requests).toHaveLength(0)
  })

  it('fails on a refused token and writes no summary', async () => {
    server = await startDopplerTestServer({ status: 401, body: '{}' })

    await expect(
      deployShadowReport({ project: 'hulyo', config: 'arthur', env: env(), apiBase: server.url, log }),
    ).rejects.toThrow(/HTTP 401/)

    await expect(fs.access(summary)).rejects.toThrow()
    expect(withoutMaskLines()).toBe('')
  })

  it('fails on a response without a config identity', async () => {
    server = await startDopplerTestServer({ status: 200, body: dopplerBody({ AWS_REGION: 'eu-west-1' }) })

    await expect(
      deployShadowReport({ project: 'hulyo', config: 'arthur', env: env(), apiBase: server.url, log }),
    ).rejects.toThrow(/no config identity/)
  })
})
