import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { check, resolveConfig } from 'prettier'
import { afterAll, describe, expect, it } from 'vitest'

import { HOOKS_REVISION } from '../hooks-revision'
import { hooksBlockDigest, ownedHooksBlock } from '../lane-table'
import {
  hasActiveClaudeHooks,
  ownedBlockMatchesHeader,
  readClaudeHooksState,
  reconcileClaudeHooks,
} from '../settings-registration'
import { CLI_ROOT, LAUNCHER_SOURCE } from './helpers/hook-harness'
import {
  FOREIGN_BASH_ENTRY,
  FOREIGN_SESSION_END,
  canonical,
  cleanupSettingsFixtures,
  legacySettings,
  makeRepo,
} from './helpers/settings-fixture'

const ARTIFACT_DIR = dirname(LAUNCHER_SOURCE)

afterAll(() => {
  cleanupSettingsFixtures()
})

const settingsOf = (root: string): string => {
  return readFileSync(join(root, '.claude/settings.json'), 'utf8')
}

const migrate = (root: string) => {
  return reconcileClaudeHooks({ projectRoot: root, write: true, artifactDir: ARTIFACT_DIR })
}

/** The 2-space serialization of one value at `depth`, as it sits inside the canonical file. */
const nested = (value: unknown, depth: number): string => {
  return JSON.stringify(value, null, 2).replaceAll('\n', `\n${'  '.repeat(depth)}`)
}

describe('reconcileClaudeHooks — a legacy source', () => {
  it('writes the owned block from the lane table and removes every legacy entry', () => {
    const root = makeRepo('source', canonical(legacySettings()))

    expect(migrate(root)).toMatchObject({ status: 'written', changes: ['launcher', 'settings'] })

    const state = readClaudeHooksState(root)

    expect(state.legacyCommands).toEqual([])
    expect(hooksBlockDigest(state.ownedBlock)).toBe(hooksBlockDigest())
    expect(ownedBlockMatchesHeader(state)).toBe(true)
    expect(hasActiveClaudeHooks(state)).toBe(true)

    expect(settingsOf(root)).not.toMatch(
      /\.claude\/hooks\/(?:bash-launcher|bash-guard|protect-files|edit-pipeline|quality-gates|setup-env)\.mjs/,
    )
  })

  it('drops the events the legacy removal left empty (SessionStart, TaskCompleted), and keeps a foreign event', () => {
    const root = makeRepo('source', canonical(legacySettings()))

    migrate(root)

    const hooks = (JSON.parse(settingsOf(root)) as { hooks: Record<string, unknown> }).hooks

    expect(Object.keys(hooks)).toEqual(['PreToolUse', 'PostToolUse', 'SessionEnd', 'SubagentStop'])
    expect(hooks.SessionEnd).toEqual(FOREIGN_SESSION_END)
  })

  it('leaves every foreign entry and every other key byte-identical, in their order', () => {
    const before = legacySettings()
    const root = makeRepo('source', canonical(before))

    migrate(root)

    const after = settingsOf(root)

    for (const key of ['permissions', 'enabledPlugins', 'extraKnownMarketplaces']) {
      expect(after).toContain(`"${key}": ${nested(before[key], 1)}`)
    }

    expect(after).toContain(nested(FOREIGN_BASH_ENTRY, 5))
    expect(after).toContain(`"SessionEnd": ${nested(FOREIGN_SESSION_END, 2)}`)
    expect(Object.keys(JSON.parse(after) as object)).toEqual(Object.keys(before))
  })

  it('keeps a prettier-collapsed key outside `hooks` byte-identical: only the `hooks` value is spliced', () => {
    const settings = legacySettings()

    const raw = canonical(settings).replace(
      `"permissions": ${nested(settings.permissions, 1)}`,
      '"permissions": { "allow": ["Bash(ls)"] }',
    )

    const root = makeRepo('source', raw)

    expect(migrate(root).status).toBe('written')
    expect(settingsOf(root)).toContain('\n  "permissions": { "allow": ["Bash(ls)"] },\n  "hooks": {\n')
    expect(settingsOf(root).endsWith(raw.slice(raw.indexOf('  "enabledPlugins"')))).toBe(true)
  })

  it('writes the shipped launcher byte for byte', () => {
    const root = makeRepo('source', canonical(legacySettings()))

    migrate(root)

    expect(readFileSync(join(root, '.claude/hooks/ik-hook-launcher.mjs'), 'utf8')).toBe(
      readFileSync(LAUNCHER_SOURCE, 'utf8'),
    )
  })

  it('is idempotent: a second run writes nothing (same inode, same mtime)', async () => {
    const root = makeRepo('source', canonical(legacySettings()))

    migrate(root)

    const settingsPath = join(root, '.claude/settings.json')
    const launcherPath = join(root, '.claude/hooks/ik-hook-launcher.mjs')
    const before = [statSync(settingsPath), statSync(launcherPath)]
    const bytes = settingsOf(root)

    await new Promise((resolve) => {
      setTimeout(resolve, 10)
    })

    expect(migrate(root)).toMatchObject({ status: 'unchanged', changes: [] })
    expect(settingsOf(root)).toBe(bytes)
    expect([statSync(settingsPath).ino, statSync(launcherPath).ino]).toEqual([before[0]!.ino, before[1]!.ino])

    expect([statSync(settingsPath).mtimeMs, statSync(launcherPath).mtimeMs]).toEqual([
      before[0]!.mtimeMs,
      before[1]!.mtimeMs,
    ])
  })

  it('writes atomically: the settings inode is replaced and no temp file is left behind', () => {
    const root = makeRepo('source', canonical(legacySettings()))
    const ino = statSync(join(root, '.claude/settings.json')).ino

    migrate(root)

    expect(statSync(join(root, '.claude/settings.json')).ino).not.toBe(ino)
    expect(readdirSync(join(root, '.claude')).sort()).toEqual(['hooks', 'settings.json'])
    expect(readdirSync(join(root, '.claude/hooks'))).toEqual(['ik-hook-launcher.mjs'])
  })

  it('produces a settings file that passes prettier --check with the repo config', async () => {
    const root = makeRepo('source', canonical(legacySettings()))

    migrate(root)

    // Resolved against a path in this repo, so the temp fixture is checked with the repo's own config.
    const options = await resolveConfig(join(CLI_ROOT, '../../../.claude/settings.json'))

    expect(await check(canonical(legacySettings()), { ...options, filepath: 'settings.json' })).toBe(true)
    expect(await check(settingsOf(root), { ...options, filepath: 'settings.json' })).toBe(true)
  })

  it('reports `withheld` and writes nothing when `write` is false', () => {
    const raw = canonical(legacySettings())
    const root = makeRepo('source', raw)

    expect(reconcileClaudeHooks({ projectRoot: root, write: false, artifactDir: ARTIFACT_DIR })).toMatchObject({
      status: 'withheld',
      changes: ['launcher', 'settings'],
    })

    expect(settingsOf(root)).toBe(raw)
  })

  it('creates the settings file in a source that has none', () => {
    const root = makeRepo('source')

    expect(migrate(root).status).toBe('written')
    expect(hooksBlockDigest(readClaudeHooksState(root).ownedBlock)).toBe(hooksBlockDigest())
  })

  it('writes in a repo that declares vendorSource', () => {
    const root = makeRepo('vendor-source', canonical(legacySettings()))

    expect(migrate(root).status).toBe('written')
  })
})

describe('reconcileClaudeHooks — refusals', () => {
  it('refuses in a vendor target and writes nothing', () => {
    const raw = canonical(legacySettings())
    const root = makeRepo('target', raw)

    expect(migrate(root).status).toBe('refused-target')
    expect(settingsOf(root)).toBe(raw)
    expect(readdirSync(join(root, '.claude'))).toEqual(['settings.json'])
  })

  it('refuses a hand-formatted settings file rather than reformatting foreign bytes', () => {
    const raw = JSON.stringify(legacySettings())
    const root = makeRepo('source', raw)

    expect(migrate(root).status).toBe('non-canonical')
    expect(settingsOf(root)).toBe(raw)
  })

  it('refuses unparseable settings', () => {
    const root = makeRepo('source', '{ not json')

    expect(migrate(root).status).toBe('unparseable')
  })

  it('refuses to downgrade a launcher from a newer CLI', () => {
    const root = makeRepo('source', canonical(legacySettings()))

    migrate(root)

    const launcherPath = join(root, '.claude/hooks/ik-hook-launcher.mjs')

    const newer = readFileSync(launcherPath, 'utf8').replace(
      `hooks-revision ${HOOKS_REVISION} `,
      `hooks-revision ${HOOKS_REVISION + 1} `,
    )

    writeFileSync(launcherPath, newer)

    expect(migrate(root).status).toBe('refused-downgrade')
    expect(readFileSync(launcherPath, 'utf8')).toBe(newer)
  })

  it('reports a missing shipped launcher instead of writing a partial migration', () => {
    const raw = canonical(legacySettings())
    const root = makeRepo('source', raw)

    expect(reconcileClaudeHooks({ projectRoot: root, write: true, artifactDir: root }).status).toBe('artifact-missing')
    expect(settingsOf(root)).toBe(raw)
  })
})

describe('reconcileClaudeHooks — ownership is the generated shape, not a mention of ik-hook', () => {
  const MENTIONS = [
    { type: 'command', command: 'echo ik-hook done' },
    { type: 'command', command: 'ik-hook bash-deploy --verbose' },
    { type: 'command', command: 'node "$CLAUDE_PROJECT_DIR"/.claude/hooks/ik-hook-launcher.mjs bash-deploy' },
  ]

  const withMentions = (): Record<string, unknown> => {
    const settings = legacySettings()
    const hooks = settings.hooks as Record<string, unknown[]>

    hooks.Notification = [{ hooks: MENTIONS }]

    return settings
  }

  it('keeps a foreign entry that mentions ik-hook byte-identical and out of the block digest', () => {
    const root = makeRepo('source', canonical(withMentions()))

    expect(migrate(root).status).toBe('written')
    expect(settingsOf(root)).toContain(`"Notification": ${nested([{ hooks: MENTIONS }], 2)}`)

    const state = readClaudeHooksState(root)

    expect(hooksBlockDigest(state.ownedBlock)).toBe(hooksBlockDigest())
    expect(ownedBlockMatchesHeader(state)).toBe(true)
    expect(migrate(root).status).toBe('unchanged')
  })

  it('does not count such an entry as a generated piece: the repo stays inactive', () => {
    const settings = withMentions()
    const hooks = settings.hooks as Record<string, unknown>

    delete hooks.PreToolUse
    delete hooks.PostToolUse
    delete hooks.TaskCompleted
    delete hooks.SessionStart

    const state = readClaudeHooksState(makeRepo('source', canonical(settings)))

    expect(state.newEntryCount).toBe(0)
    expect(hasActiveClaudeHooks(state)).toBe(false)
  })
})

describe('reconcileClaudeHooks — a settings edit that lands during the write', () => {
  it('refuses, keeps the concurrent edit, and writes neither file', () => {
    const root = makeRepo('source', canonical(legacySettings()))
    const concurrent = canonical({ ...legacySettings(), model: 'opus' })

    const result = reconcileClaudeHooks({
      projectRoot: root,
      write: true,
      artifactDir: ARTIFACT_DIR,
      beforePersist: () => {
        writeFileSync(join(root, '.claude/settings.json'), concurrent)
      },
    })

    expect(result.status).toBe('changed-during-write')
    expect(result.message).toMatch(/changed while it was being regenerated — nothing was written; re-run/)
    expect(settingsOf(root)).toBe(concurrent)
    expect(readdirSync(join(root, '.claude'))).toEqual(['settings.json'])
  })
})

describe('readClaudeHooksState', () => {
  it('sees a legacy-only repo as inactive', () => {
    const state = readClaudeHooksState(makeRepo('target', canonical(legacySettings())))

    expect(hasActiveClaudeHooks(state)).toBe(false)
    expect(state.legacyCommands).toHaveLength(6)
  })

  it('names each lane of the generated block, closed lanes behind the launcher', () => {
    const root = makeRepo('source')

    migrate(root)

    expect(readClaudeHooksState(root).lanes).toEqual([
      { lane: 'bash-deploy', closed: true },
      { lane: 'bash-advise', closed: false },
      { lane: 'edit-protect', closed: true },
      { lane: 'edit-check', closed: false },
      { lane: 'subagent-qa', closed: false },
    ])

    expect(Object.keys(ownedHooksBlock())).toEqual(['PreToolUse', 'PostToolUse', 'SubagentStop'])
  })
})
