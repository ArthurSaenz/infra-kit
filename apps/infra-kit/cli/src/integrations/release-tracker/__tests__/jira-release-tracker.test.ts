import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  JiraApiError,
  createJiraVersion,
  deliverJiraRelease,
  findVersionById,
  findVersionByName,
  getMyJiraPermissions,
  getProjectVersions,
  getVersionRelatedIssueCounts,
  loadJiraConfig,
  loadJiraConfigOptional,
  removeJiraVersion,
  updateJiraVersion,
} from 'src/integrations/jira'

import { getReleaseTracker } from '../index'
import { createJiraReleaseTracker } from '../jira-release-tracker'

vi.mock('src/integrations/jira', async (importOriginal) => {
  return {
    ...(await importOriginal<typeof import('src/integrations/jira')>()),
    createJiraVersion: vi.fn(),
    deliverJiraRelease: vi.fn(),
    findVersionById: vi.fn(),
    findVersionByName: vi.fn(),
    getMyJiraPermissions: vi.fn(),
    getProjectVersions: vi.fn(),
    getVersionRelatedIssueCounts: vi.fn(),
    loadJiraConfig: vi.fn(),
    loadJiraConfigOptional: vi.fn(),
    removeJiraVersion: vi.fn(),
    updateJiraVersion: vi.fn(),
  }
})

const config = { baseUrl: 'https://jira.example.com', token: 'secret-token', email: 'e@example.com', projectId: 10_001 }

const version = (overrides: Record<string, unknown> = {}) => {
  return { id: '42', self: '', name: 'v1.2.3', archived: false, released: false, projectId: 10_001, ...overrides }
}

const release = (overrides: Record<string, unknown> = {}) => {
  return {
    id: '42',
    name: 'v1.2.3',
    description: null,
    plannedDate: null,
    state: 'open',
    url: 'https://jira.example.com/projects/10001/versions/42/tab/release-report-all-issues',
    ...overrides,
  }
}

const tracker = createJiraReleaseTracker(config)

beforeEach(() => {
  vi.clearAllMocks()
})

describe('reading releases from Jira', () => {
  it('maps a full version', async () => {
    vi.mocked(getProjectVersions).mockResolvedValue([version({ description: 'Ship it', releaseDate: '2027-01-31' })])

    expect(await tracker.listReleases()).toEqual([release({ description: 'Ship it', plannedDate: '2027-01-31' })])
    expect(getProjectVersions).toHaveBeenCalledWith(config)
  })

  it('reads an absent or empty description and date as null', async () => {
    vi.mocked(getProjectVersions).mockResolvedValue([version(), version({ description: '', releaseDate: '' })])

    expect(await tracker.listReleases()).toEqual([release(), release()])
  })

  it.each([
    [{}, 'open'],
    [{ released: true }, 'released'],
    [{ archived: true }, 'archived'],
    [{ released: true, archived: true }, 'released'],
  ])('reads %j as %s', async (flags, state) => {
    vi.mocked(findVersionByName).mockResolvedValue(version(flags))

    expect(await tracker.findByName('v1.2.3')).toEqual(release({ state }))
    expect(findVersionByName).toHaveBeenCalledWith('v1.2.3', config)
  })

  it('finds by id, and answers null for an unknown name or id', async () => {
    vi.mocked(findVersionById).mockResolvedValueOnce(version()).mockResolvedValueOnce(null)
    vi.mocked(findVersionByName).mockResolvedValue(null)

    expect(await tracker.findById('42')).toEqual(release())
    expect(await tracker.findById('43')).toBeNull()
    expect(await tracker.findByName('v9')).toBeNull()
    expect(findVersionById).toHaveBeenCalledWith('42', config)
  })

  it('counts issues as one row per Jira field, fixVersion first', async () => {
    vi.mocked(getVersionRelatedIssueCounts).mockResolvedValue({ issuesFixedCount: 3, issuesAffectedCount: 1 })

    expect(await tracker.countLinkedIssues('42')).toEqual([
      { field: 'fixVersion', count: 3 },
      { field: 'affectsVersion', count: 1 },
    ])

    expect(getVersionRelatedIssueCounts).toHaveBeenCalledWith('42', config)
  })
})

describe('writing releases to Jira', () => {
  it('creates an unreleased version, with a date only when there is one', async () => {
    vi.mocked(createJiraVersion).mockResolvedValue({ success: true, version: version() })

    expect(await tracker.create({ name: 'v1.2.3', description: '' })).toEqual(release())
    await tracker.create({ name: 'v1.2.3', description: 'd', plannedDate: '2027-01-31' })

    const body = { name: 'v1.2.3', projectId: 10_001, released: false, archived: false }

    expect(vi.mocked(createJiraVersion).mock.calls).toStrictEqual([
      [{ ...body, description: '' }, config],
      [{ ...body, description: 'd', releaseDate: '2027-01-31' }, config],
    ])
  })

  it.each([
    [{}, {}],
    [{ name: 'v1.3.0' }, { name: 'v1.3.0' }],
    [{ description: '' }, { description: '' }],
    [{ plannedDate: null }, { releaseDate: null }],
    [{ plannedDate: '2027-01-31' }, { releaseDate: '2027-01-31' }],
  ])('updates %j by sending only %j', async (changes, sent) => {
    vi.mocked(updateJiraVersion).mockResolvedValue({ success: true, version: version() })

    expect(await tracker.update('42', changes)).toEqual(release())
    expect(vi.mocked(updateJiraVersion).mock.calls).toStrictEqual([[{ versionId: '42', ...sent }, config]])
  })

  it('refuses an answer without a version', async () => {
    vi.mocked(createJiraVersion).mockResolvedValue({ success: true } as never)
    vi.mocked(updateJiraVersion).mockResolvedValue({ success: true } as never)

    await expect(tracker.create({ name: 'v1.2.3', description: '' })).rejects.toThrow(/without a version/)
    await expect(tracker.update('42', {})).rejects.toThrow(/without a version/)
  })

  it('marks a release delivered by its name', async () => {
    await tracker.markDelivered('v1.2.3')

    expect(deliverJiraRelease).toHaveBeenCalledWith({ versionName: 'v1.2.3' }, config)
  })

  it('moves both kinds of link to the same version on removal', async () => {
    await tracker.remove('42', { moveIssuesTo: '43' })
    await tracker.remove('42', {})

    expect(vi.mocked(removeJiraVersion).mock.calls).toEqual([
      [{ versionId: '42', moveFixIssuesTo: '43', moveAffectedIssuesTo: '43' }, config],
      [{ versionId: '42' }, config],
    ])
  })

  it.each([
    [{ ADMINISTER_PROJECTS: true, ADMINISTER: false }, true],
    [{ ADMINISTER_PROJECTS: false, ADMINISTER: true }, true],
    [{ ADMINISTER_PROJECTS: false, ADMINISTER: false }, false],
  ])('with permissions %j, rename access is %s', async (granted, allowed) => {
    vi.mocked(getMyJiraPermissions).mockResolvedValue(granted)

    expect(await tracker.checkRenameAccess()).toMatchObject({ allowed })
    expect(getMyJiraPermissions).toHaveBeenCalledWith(config, ['ADMINISTER_PROJECTS', 'ADMINISTER'])
  })
})

describe('the provider', () => {
  const provider = getReleaseTracker()

  const failure = (status: number, seraphLoginReason: string | null) => {
    return new JiraApiError({ status, seraphLoginReason, body: '', context: 'Failed' })
  }

  it('connects, and keeps the credentials out of the tracker object', async () => {
    vi.mocked(loadJiraConfig).mockResolvedValue(config)

    const connected = await provider.connect()

    expect(Object.keys(connected)).not.toContain('token')
    expect(JSON.stringify(connected)).not.toContain('secret-token')
  })

  it('answers null when Jira is not configured', async () => {
    vi.mocked(loadJiraConfigOptional).mockResolvedValueOnce(null).mockResolvedValueOnce(config)

    expect(await provider.connectOptional()).toBeNull()
    expect(await provider.connectOptional()).not.toBeNull()
  })

  it('gives the token hint for rejected credentials only', () => {
    const rejected = failure(404, 'AUTHENTICATED_FAILED')

    expect(provider.readFailure(rejected)).toEqual({
      message: rejected.message,
      authHint: 'reissue the Atlassian API token and update JIRA_TOKEN',
    })

    for (const status of [403, 404, 500]) {
      expect(provider.readFailure(failure(status, null))).toMatchObject({ authHint: null })
    }

    expect(provider.readFailure(new Error('git failed'))).toBeNull()
  })

  it('finds the release a PR body links to by its url', () => {
    expect(provider.findReleaseId(`${release().url}\n\nnotes`)).toBe('42')
    expect(provider.findReleaseId('no link')).toBeNull()
  })
})
