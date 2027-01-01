import { readFileSync, readdirSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { describe, expect, it } from 'vitest'

import { LOCAL_PROCESS_FILES } from '../../../scripts/service-boundary.js'
import {
  BINARY_OWNERS,
  exportedNames,
  fetchCallers,
  forbiddenDynamicImports,
  foreignLiteralArgv,
  foreignTaggedCalls,
  importersOf,
  importersOfPath,
  importsIntoOtherAdapters,
  nodeHttpImporters,
  staticImports,
  trackerTermsIn,
  unlistedAdapterBinaries,
} from './service-scan'
import type { SourceFile } from './service-scan'

/**
 * One owner per external service: only `src/integrations/<service>` runs its binary. ESLint bans the spawn
 * imports elsewhere; this test covers what an import ban cannot see. Every list is compared by equality, so
 * a new offender and a stale entry both fail.
 */
const SRC = resolve(import.meta.dirname, '../..')

const files: SourceFile[] = readdirSync(SRC, { recursive: true, encoding: 'utf8' })
  .map((path) => {
    return path.split(sep).join('/')
  })
  .filter((path) => {
    return /\.tsx?$/.test(path) && !/(?:^|\/)(?:__tests__|__fixtures__|node_modules)\//.test(path)
  })
  .sort()
  .map((path) => {
    return { path, text: readFileSync(join(SRC, path), 'utf8') }
  })

const spawnPrimitivesOf = ({ text }: SourceFile): string[] => {
  return staticImports(text).flatMap(({ isTypeOnly, names, from }) => {
    if (isTypeOnly) return []
    if (from === 'zx' && names.includes('$')) return ['$']

    return from === 'node:child_process' ? [from] : []
  })
}

/**
 * Functions that run a command they get as data, so no scan of their callers sees the binary. `home` holds
 * the function; the importers are the only ones allowed.
 */
const RAW_DOORS: { name: string; home: string; importers: string[] }[] = [
  {
    name: 'defaultClaudeRunner',
    home: 'integrations/claude/',
    importers: [],
  },
  {
    name: 'runGit',
    home: 'integrations/git/',
    importers: [
      'commands/gh-merge-dev/resolution/continue.ts',
      'commands/gh-merge-dev/resolution/git-probes.ts',
      'commands/gh-merge-dev/resolution/git-text.ts',
      'commands/gh-merge-dev/resolution/hand-off.ts',
      'commands/gh-merge-dev/resolution/prepare.ts',
      'commands/gh-merge-dev/resolution/record-logic.ts',
      'commands/vendor-sync/source-preflight.ts',
      'lib/vendor/sync/apply.ts',
      'lib/vendor/sync/commit.ts',
      'lib/vendor/sync/modules.ts',
      'lib/vendor/sync/probe.ts',
      'lib/vendor/sync/tracked-files.ts',
    ],
  },
  {
    name: 'runOrca',
    home: 'integrations/orca/',
    importers: ['commands/worktrees-remove/remove-self.ts', 'dev/orca-dev.ts'],
  },
  {
    name: 'quietShell',
    home: 'lib/quiet-shell/',
    importers: ['commands/doctor/checks/command.ts', 'lib/dependency-probe/default-probe-deps.ts'],
  },
  {
    name: 'runShellCommand',
    home: 'lib/quiet-shell/',
    importers: ['commands/gh-merge-dev/merge-run.ts', 'commands/gh-merge-dev/resolution/verify.ts'],
  },
  {
    name: 'withQuietShell',
    home: 'lib/quiet-shell/',
    importers: ['commands/gh-release-deliver/gh-release-deliver.ts'],
  },
  {
    name: 'checkCommand',
    home: 'commands/doctor/checks/command.ts',
    importers: ['commands/doctor/checks/claude-plugin.ts', 'commands/doctor/doctor.ts'],
  },
  {
    name: 'spawnForwardingSignals',
    home: 'lib/spawn-forwarding-signals/',
    importers: [
      'commands/e2e/e2e.ts',
      'commands/e2e/playwright-browsers.ts',
      'commands/heavy/heavy.ts',
      'commands/invoke/run-handler.ts',
    ],
  },
  {
    name: 'defaultToolkitDeps',
    home: 'lib/deploy-toolkit/',
    importers: ['commands/deploy-run/deploy-run.ts'],
  },
  {
    name: 'defaultIkHookProbeDeps',
    home: 'lib/claude-hooks/',
    importers: ['commands/audit/claude-hooks-check.ts', 'commands/doctor/checks/claude-hooks.ts'],
  },
  {
    name: 'runRecipe',
    home: 'lib/dependency-install/',
    importers: ['commands/setup/converge.ts'],
  },
  {
    name: 'launchScript',
    home: 'dev/launch-script.ts',
    importers: ['dev/dev-server.ts'],
  },
  {
    name: 'runCommand',
    home: 'lib/run-command/',
    importers: ['integrations/launchd/launchctl.ts', 'lib/machine/daemon-deps.ts', 'lib/machine/identity.ts'],
  },
]

describe('each service binary runs in its adapter only', () => {
  it('sweeps a non-trivial tree', () => {
    expect(files.length).toBeGreaterThan(300)
  })

  it('has no tagged call outside the owner', () => {
    expect(foreignTaggedCalls(files)).toEqual([])
  })

  it('has no literal argv outside the owner, except the hook bin and the deploy toolchain', () => {
    expect(foreignLiteralArgv(files)).toEqual([
      'lib/claude-hooks/lanes/subagent-qa/gate.ts git',
      'lib/deploy-toolkit/deploy-toolkit.ts aws',
      'lib/deploy-toolkit/web-function-deploy.ts aws',
      'lib/deploy-toolkit/web-function-deploy.ts git',
      'lib/deploy-toolkit/web-function-probe.ts aws',
    ])
  })

  it('has an owner row for every binary an adapter runs', () => {
    expect(unlistedAdapterBinaries(files)).toEqual([])
  })

  // Positive control: a pattern that matches nothing would make the checks above vacuous.
  it.each(['doppler', 'gh', 'git', 'orca'])('sees the real `%s` calls in the owner', (binary) => {
    const owned = files.filter(({ path }) => {
      return path.startsWith(BINARY_OWNERS[binary] as string)
    })

    const moved = owned.map(({ path, text }) => {
      return { path: `elsewhere/${path}`, text }
    })

    expect(
      foreignTaggedCalls(moved).some((finding) => {
        return finding.endsWith(` ${binary}`)
      }),
    ).toBe(true)
  })
})

describe('raw doors are open to the pinned callers only', () => {
  it.each(RAW_DOORS)('$name', ({ name, home, importers }) => {
    expect(importersOf(name, home, files)).toEqual(importers)
  })
})

const JIRA_PATH = /integrations\/jira(?:\/|$)|^\.\.\/jira(?:\/|$)/

const textOf = (path: string): string => {
  return files.find((file) => {
    return file.path === path
  })?.text as string
}

describe('only the release tracker knows Jira', () => {
  it('has one importer of the Jira adapter', () => {
    expect(importersOfPath(JIRA_PATH, 'integrations/jira/', files)).toEqual([
      'integrations/release-tracker/jira-release-tracker.ts',
    ])
  })

  it('has one importer of the Jira mapping', () => {
    expect(importersOfPath(/jira-release-tracker/, '-', files)).toEqual(['integrations/release-tracker/index.ts'])
  })

  it('exports the choice and the port types, and no Jira type', () => {
    expect(exportedNames(textOf('integrations/release-tracker/index.ts'))).toEqual([
      'LinkedIssueCount',
      'NewRelease',
      'ReleaseChanges',
      'ReleaseState',
      'ReleaseTracker',
      'ReleaseTrackerProvider',
      'RenameAccess',
      'TrackedRelease',
      'TrackerFailure',
      'getReleaseTracker',
    ])
  })

  it('has no Jira term in the port', () => {
    expect(trackerTermsIn(textOf('integrations/release-tracker/types.ts'))).toEqual([])
  })
})

describe('other ways around an adapter', () => {
  it('has no dynamic import of a spawn primitive or of an adapter leaf', () => {
    expect(forbiddenDynamicImports(files)).toEqual([])
  })

  it('has no relative import from one adapter into another', () => {
    expect(importsIntoOtherAdapters(files)).toEqual([])
  })

  it('calls fetch in the adapters and the local health probe only', () => {
    const outside = fetchCallers(files).filter((path) => {
      return !path.startsWith('integrations/')
    })

    expect(outside).toEqual(['dev/health-probe.ts'])
  })

  it('opens http and https only for local servers and the machine daemon', () => {
    const outside = (module: 'http' | 'https') => {
      return nodeHttpImporters(module, files).filter((path) => {
        return !path.startsWith('integrations/')
      })
    }

    expect(outside('http')).toEqual(['dev/atlas/atlas-server.ts', 'dev/forward-request.ts', 'lib/machine/health.ts'])
    expect(outside('https')).toEqual(['lib/machine/http-server.ts'])
  })
})

describe('the exempt list matches the source', () => {
  it.each(Object.entries(LOCAL_PROCESS_FILES))('%s imports exactly %s', (path, primitive) => {
    const file = files.find((entry) => {
      return `src/${entry.path}` === path
    })

    expect(file && spawnPrimitivesOf(file)).toEqual([primitive])
  })
})

describe('the scanner reports each forbidden form', () => {
  const at = (path: string, text: string): SourceFile[] => {
    return [{ path, text }]
  }

  it.each([
    ['a bare tag', '$`git status`'],
    ['a configured tag', '$({ quiet: true })`git status`'],
    ['a helper that returns a shell', 'quietShell()`git status`'],
  ])('%s', (_name, text) => {
    expect(foreignTaggedCalls(at('commands/x/x.ts', text))).toEqual(['commands/x/x.ts git'])
  })

  it.each([
    "spawn('gh', ['pr'])",
    "capture('gh', ['pr'])",
    "execFileSync('gh')",
    "execSync('gh pr list')",
    'execSync(`gh pr list`)',
  ])('literal argv: %s', (text) => {
    expect(foreignLiteralArgv(at('commands/x/x.ts', text))).toEqual(['commands/x/x.ts gh'])
  })

  it.each([
    'zx',
    'zx/core',
    'node:child_process',
    'child_process',
    'src/integrations/gh/pr-status',
    '../../integrations/gh/pr-status',
  ])('dynamic import of %s', (specifier) => {
    expect(forbiddenDynamicImports(at('commands/x/x.ts', `await import('${specifier}')`))).toEqual([
      `commands/x/x.ts ${specifier}`,
    ])
  })

  it('a relative import from one adapter into another', () => {
    const file = (from: string) => {
      return at('integrations/gh/gh-release-prs/x.ts', `import { a } from '${from}'`)
    }

    expect(importsIntoOtherAdapters(file('../../git/merge-refs'))).toEqual([
      'integrations/gh/gh-release-prs/x.ts ../../git/merge-refs',
    ])

    expect(importsIntoOtherAdapters(file('../pr-status'))).toEqual([])
  })

  it('allows a dynamic import of an adapter index', () => {
    expect(forbiddenDynamicImports(at('commands/x/x.ts', "await import('src/integrations/gh')"))).toEqual([])
  })

  it('a binary without an owner row inside the adapter layer', () => {
    expect(unlistedAdapterBinaries(at('integrations/new/run.ts', '$`newtool list`'))).toEqual([
      'integrations/new/run.ts newtool',
    ])

    expect(unlistedAdapterBinaries(at('integrations/new/run.ts', "spawn('newtool', ['list'])"))).toEqual([
      'integrations/new/run.ts newtool',
    ])
  })

  it.each(RAW_DOORS)('a new importer of $name', ({ name, home }) => {
    expect(importersOf(name, home, at('commands/x/x.ts', `import { a, ${name} } from 'y'`))).toEqual([
      'commands/x/x.ts',
    ])

    expect(importersOf(name, home, at('commands/x/x.ts', `import { type ${name} } from 'y'`))).toEqual([])
  })

  it.each([
    "import * as git from 'src/integrations/git'\nawait git.runGit('/r', [])",
    "const { runGit } = await import('src/integrations/git')",
    "const { runGit } = await import('../../integrations/git')",
    "import {\n  // plumbing: see x.y\n  runGit,\n  /* and this */ showFile,\n} from 'src/integrations/git'",
  ])('another way to import a raw door: %j', (text) => {
    expect(importersOf('runGit', 'integrations/git/', at('commands/x/x.ts', text))).toEqual(['commands/x/x.ts'])
  })

  it('a namespace or lazy import that does not use the door', () => {
    const files = at('commands/x/x.ts', "const { showFile } = await import('src/integrations/git')")

    expect(importersOf('runGit', 'integrations/git/', files)).toEqual([])
  })

  it.each([
    "import type { JiraConfig } from 'src/integrations/jira'",
    "import { findVersionById } from 'src/integrations/jira/api'",
    "import { findVersionById } from '../jira/api'",
    "const jira = await import('src/integrations/jira')",
  ])('a new importer of Jira: %s', (text) => {
    expect(importersOfPath(JIRA_PATH, 'integrations/jira/', at('integrations/gh/x.ts', text))).toEqual([
      'integrations/gh/x.ts',
    ])
  })

  it('a Jira term in the port and an extra export of the tracker index', () => {
    expect(trackerTermsIn('interface A { projectId: number }')).toEqual(['projectId'])

    expect(exportedNames("export type {\n  A,\n  JiraConfig,\n} from './x'\nexport const b = 1")).toEqual([
      'A',
      'JiraConfig',
      'b',
    ])
  })

  it('a new importer of node:http and a new fetch', () => {
    expect(nodeHttpImporters('http', at('commands/x/x.ts', "import http from 'node:http'"))).toEqual([
      'commands/x/x.ts',
    ])

    expect(fetchCallers(at('commands/x/x.ts', 'await fetch(url)'))).toEqual(['commands/x/x.ts'])
  })
})
