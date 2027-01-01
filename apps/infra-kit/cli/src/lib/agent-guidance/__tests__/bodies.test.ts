import { describe, expect, it } from 'vitest'

import { extractVersion } from 'src/lib/managed-block'
import { E2E_SCRIPTS, E2E_SLOW_MO_DEMO_MS } from 'src/lib/package-config'
import { PACKAGE_TYPES } from 'src/lib/workspace-packages'
import type { PackageType } from 'src/lib/workspace-packages'

import { buildDesignSkeleton } from '../bodies/design-skeleton'
import { buildPackageBody } from '../bodies/package-body'
import { buildRootBody } from '../bodies/root-body'
import {
  PACKAGE_MARKER_END,
  PACKAGE_MARKER_START,
  PACKAGE_VERSION_PREFIX,
  ROOT_MARKER_END,
  ROOT_MARKER_START,
  ROOT_VERSION_PREFIX,
} from '../markers'

const VERSION = '0.4.0'
const PACKAGE_NAME = '@hulyo/client-ui'
const REL_DIR = 'apps/client/ui'

const body = (type: PackageType, overrides: { hasReadme?: boolean; hasDesign?: boolean } = {}): string => {
  return buildPackageBody({
    version: VERSION,
    type,
    packageName: PACKAGE_NAME,
    relDir: REL_DIR,
    hasReadme: overrides.hasReadme ?? true,
    hasDesign: overrides.hasDesign ?? false,
  })
}

/**
 * Rendered line count per type, with a `README.md`; one fewer without it.
 *
 * Exact numbers rather than a `<= 25` budget, and this is the primary guard on the
 * markdown resources. Prettier's characteristic damage to those files is to leave
 * every token in place and insert a line *beside* one — which a placeholder-presence
 * check cannot see, and which `prettier-check` cannot see either once `prettier-fix`
 * has written the damage into the file. A count fails loudly on exactly that class.
 *
 * Every count includes the trailing blank line that keeps the end marker prettier-clean.
 * The budget is tight: the prose budget is 25 lines, and frontend's prose is at it.
 * Adding a line to the shared region of the five resource files puts frontend over. e2e is the deliberate exception: its Structure / Naming /
 * Tags sections are the suite's conventions, asked to live in the package CLAUDE.md
 * rather than behind a skill.
 */
const LINE_COUNTS: Readonly<Record<PackageType, number>> = {
  frontend: 26,
  backend: 26,
  lib: 24,
  e2e: 71,
  mobile: 25,
}

describe('buildPackageBody — every type', () => {
  it.each([...PACKAGE_TYPES])('%s renders exactly its expected line count', (type) => {
    expect(body(type).split('\n')).toHaveLength(LINE_COUNTS[type])
    expect(body(type, { hasReadme: false }).split('\n')).toHaveLength(LINE_COUNTS[type] - 1)
  })

  it.each([...PACKAGE_TYPES])('%s names the package, its directory and its type', (type) => {
    const rendered = body(type)

    expect(rendered).toContain(`# ${PACKAGE_NAME}`)
    expect(rendered).toContain(`\`${REL_DIR}\``)
    expect(rendered).toContain(`**${type}**`)
  })

  it.each([...PACKAGE_TYPES])('%s puts the version line first and round-trips through extractVersion', (type) => {
    const rendered = body(type)

    expect(rendered.split('\n')[0]).toBe(`${PACKAGE_VERSION_PREFIX}${VERSION} ${type} -->`)
    expect(extractVersion(rendered, PACKAGE_VERSION_PREFIX)).toBe(VERSION)
  })

  it.each([...PACKAGE_TYPES])('%s contains no marker string of either pair', (type) => {
    const rendered = body(type)

    for (const marker of [PACKAGE_MARKER_START, PACKAGE_MARKER_END, ROOT_MARKER_START, ROOT_MARKER_END]) {
      expect(rendered).not.toContain(marker)
    }
  })

  // The per-rule `toContain` loop that stood here is deliberately gone. With the
  // rules now living in `resources/package/<type>.md`, its only possible source is
  // the same file the renderer reads, so it could only ever assert that a parse
  // equals itself. The characterization snapshot in `bodies-snapshot.test.ts` is
  // its replacement and is a genuine literal-string contract.

  it('renders a different body per type', () => {
    const bodies = PACKAGE_TYPES.map((type) => {
      return body(type)
    })

    expect(new Set(bodies).size).toBe(PACKAGE_TYPES.length)
  })
})

describe('buildPackageBody — conditional bullets', () => {
  it.each([...PACKAGE_TYPES])('%s omits the README bullet when the file is absent', (type) => {
    expect(body(type, { hasReadme: false })).not.toContain('`README.md`')
    expect(body(type, { hasReadme: true })).toContain('`README.md`')
  })

  it.each([...PACKAGE_TYPES])('%s names DESIGN.md only when it is a frontend or mobile package', (type) => {
    const namesDesign = body(type).includes('`DESIGN.md`')

    expect(namesDesign).toBe(type === 'frontend' || type === 'mobile')
  })

  it('tells the agent to ask rather than invent a missing DESIGN.md', () => {
    expect(body('frontend')).toContain('ask before inventing one')
  })

  it('names docs/e2e-playwright.md in the e2e body only when the repo has it', () => {
    const withDoc = buildPackageBody({
      version: VERSION,
      type: 'e2e',
      packageName: PACKAGE_NAME,
      relDir: REL_DIR,
      hasReadme: true,
      hasDesign: false,
      hasE2eDoc: true,
    })

    expect(withDoc).toContain('`docs/e2e-playwright.md`')
    expect(withDoc.split('\n')).toHaveLength(LINE_COUNTS.e2e + 1)
    expect(body('e2e')).not.toContain('e2e-playwright')
  })

  it('names only the checks, build step and public surface a lib package actually has', () => {
    const lib = (scripts: string[], hasPublicSurface: boolean): string => {
      return buildPackageBody({
        version: VERSION,
        type: 'lib',
        packageName: PACKAGE_NAME,
        relDir: REL_DIR,
        hasReadme: true,
        hasDesign: false,
        scripts,
        hasPublicSurface,
      })
    }

    const bare = lib(['infra-kit-check'], false)

    expect(bare).not.toContain('pnpm run ts-check')
    expect(bare).not.toContain('pnpm run build')
    expect(bare).not.toContain('public surface')
    expect(bare.split('\n')).toHaveLength(LINE_COUNTS.lib - 3)

    const partial = lib(['ts-check', 'test', 'build'], true)

    expect(partial).toContain('`pnpm run ts-check && pnpm run test` — this package only.')
    expect(partial).toContain('Run `pnpm run build`')
    expect(partial.split('\n')).toHaveLength(LINE_COUNTS.lib)
  })

  it.each([...PACKAGE_TYPES])('%s names the shared e2e scripts only when it is an e2e package', (type) => {
    expect(body(type).includes('`e2e-test-ui-demo`')).toBe(type === 'e2e')
  })

  it('quotes the demo slow-motion default the e2e-test-ui-demo script actually sets', () => {
    expect(E2E_SCRIPTS['e2e-test-ui-demo']).toContain(`:-${E2E_SLOW_MO_DEMO_MS}}`)
    expect(body('e2e')).toContain(`\`E2E_SLOW_MO=${E2E_SLOW_MO_DEMO_MS}\``)
    expect(body('e2e')).toContain(`${E2E_SLOW_MO_DEMO_MS / 1000} s`)
  })
})

describe('buildRootBody', () => {
  const rendered = buildRootBody(VERSION)

  it('puts the version line first and round-trips through extractVersion', () => {
    expect(rendered.split('\n')[0]).toBe(`${ROOT_VERSION_PREFIX}${VERSION} -->`)
    expect(extractVersion(rendered, ROOT_VERSION_PREFIX)).toBe(VERSION)
  })

  it('contains no marker string of either pair', () => {
    for (const marker of [ROOT_MARKER_START, ROOT_MARKER_END, PACKAGE_MARKER_START, PACKAGE_MARKER_END]) {
      expect(rendered).not.toContain(marker)
    }
  })

  it('documents the fix writer, the setup command and the per-package convention', () => {
    expect(rendered).toContain('`ik audit --fix`')

    expect(rendered).toContain(
      '`ik setup` — set up infra-kit on this machine: shell integration, the Claude Code skills plugin, and the external CLIs (brew, git, aws, gh, doppler, portless).',
    )

    expect(rendered).toContain('Every workspace package has its own CLAUDE.md with package-scoped rules')
  })

  // The two halves of a split that is easy to collapse and expensive to collapse wrongly.
  // `audit --fix --root` WRITES this block; `setup` installs. Naming `setup` as the generator
  // would print "regenerating documentation means running the installer" into every consumer's
  // committed CLAUDE.md — and `pnpm run setup` (a different, also-mutating command) exists in all
  // of them, so a wrong guess succeeds at the wrong thing instead of erroring.
  it('names `audit --fix --root` as its own generator, never `setup`', () => {
    expect(rendered).toContain('This block is generated by `ik audit --fix --root`')
    expect(rendered).not.toContain('generated by `ik setup`')
    expect(rendered).not.toContain('generated by `infra-kit setup`')
  })

  // I-8. `init` no longer exists, and nothing this CLI generates may name it: a consumer's committed
  // block is rewritten only when someone runs the regenerating command inside that repo, so an
  // instruction naming a removed command is exactly the text that cannot self-heal — it would sit
  // there failing at the parser until a human noticed.
  it('renders no `ik init` / `infra-kit init` instruction', () => {
    expect(rendered).not.toContain('ik init')
    expect(rendered).not.toContain('infra-kit init')
  })

  // Asserted line by line because the wording is a contract the user approved verbatim: a
  // fragment match would let a reworded bullet through, and the snapshot's update path is `vitest -u`.
  it('carries the package / feature / service taxonomy, between Agents and Writing code', () => {
    const architectureLines = [
      '## Architecture',
      'Everything is a package, a feature, or a service — there is no fourth kind.',
      '- **Repo → packages.** All code lives in a workspace package: `apps/<app>/<role>` (`ui`, `api`, …) or `packages/<name>`. Never add code at the repo root or create a new top-level folder; the only exception is agent tooling in `.claude/`.',
      '- **Frontend → features.** Every piece of UI behaviour is a feature in `src/features/<name>/`. Routes/pages and `app/` only compose features; `components/` and `lib/` hold shared, domain-free primitives.',
      '- **Backend → services.** Every piece of backend behaviour is a service in `src/services/<name>`. Controllers only parse the request and call a service; `lib/` holds shared, domain-free helpers.',
      '- **Libraries and CLIs → the package itself.** A package that is neither frontend nor backend has no features or services: follow the `src/` folders it already has.',
      '- **Boundaries.** Import a feature or a service only through its `index.ts`. Imports go down the layers, never up: `app` → `pages`/`routes` → `features` → `components`/`lib`; controllers → services.',
      '- Layout details: the `/infra-kit:fe-architect` and `/infra-kit:be-architect` skills. ESLint enforces the folder and import rules.',
      '- Before writing code, name the package and the feature or service it belongs to; extend the one that already owns the domain before creating a new one. If it fits none, stop and ask — never invent another kind of folder.',
      '- The rule governs new code. Do not move existing code to satisfy it unless asked.',
    ]

    const lines = rendered.split('\n')

    for (const line of architectureLines) {
      expect(lines).toContain(line)
    }

    expect(lines.indexOf('## Architecture')).toBeGreaterThan(lines.indexOf('## Agents'))
    expect(lines.indexOf('## Architecture')).toBeLessThan(lines.indexOf('## Writing code'))
  })

  it('renders exactly 61 lines', () => {
    // Same net as the per-type counts, extended to the two resources `PACKAGE_TYPES`
    // does not reach. The root body carries no placeholder today, so this count is the
    // ONLY net against the prettier-inserts-a-line class here — the alternative backstop
    // is a snapshot whose update path is `vitest -u`.
    expect(rendered.split('\n')).toHaveLength(61)
  })

  it('keeps the pre-existing command and convention text', () => {
    expect(rendered).toContain('# infra-kit')
    expect(rendered).toContain('`ik env-load [-c <config>]`')
    expect(rendered).toContain("the project's `defaultEnv`")
    expect(rendered).toContain('`ik release merge-dev`')
    // The skill has `disable-model-invocation`: sending an agent to it made agents run the CLI with no qa.
    expect(rendered).not.toContain('`/infra-kit:merge-dev` skill is the agent entry point')
    expect(rendered).toContain('an agent cannot invoke it and asks the human to type it')
    expect(rendered).toContain('Tickets are prefixed by area')
  })

  it('tells the agent to relaunch at the repository root when the skills are absent, naming no MCP server', () => {
    expect(rendered).toContain(
      "Launch Claude Code at the repository root: the infra-kit plugin (the `/infra-kit:*` skills) and this repo's `.claude/settings.json` hooks load only from there. If the `/infra-kit:*` skills are absent, this is a subdirectory session — restart Claude Code at the root.",
    )

    expect(rendered).not.toMatch(/mcp__/)
  })

  /**
   * The agent contract the skills rely on (plan §3.3, §3.8): the CLI over Bash with `--agent --json`,
   * preview-then-`--yes` on a mutating command, and no prefix allow over one — the same rule the
   * `Agent allowlist` doctor row warns on.
   */
  it('documents the CLI-on-PATH agent model: --agent --json, preview then --yes, no prefix allow', () => {
    expect(rendered).toContain('## Agents')
    expect(rendered).toContain('`infra-kit <command> --agent --json`')
    expect(rendered).toContain('The `/infra-kit:*` skills are the entry points')

    expect(rendered).toContain(
      'A confirm-gated command (`release create|remove|edit|rename|merge-dev|deploy-all|deploy-selected`, `release merge-dev --continue|--abort`, `feature create`, `worktrees add|remove|sync`, `vendor sync`, `invoke`) previews its plan',
    )

    expect(rendered).toContain('re-run the same argv with `--yes` to execute')
    expect(rendered).toContain('`env-load`, `env-clear` and `infra-kit setup` have no confirm step and run once')
    expect(rendered).toContain('`release deliver` is human-only and is refused under agent mode')
    expect(rendered).toContain('Never put a mutating command behind a prefix allow')
    expect(rendered).toContain('`argument_required`')
  })
})

describe('buildDesignSkeleton', () => {
  const rendered = buildDesignSkeleton(PACKAGE_NAME)

  it('opens with YAML front matter carrying every spec key', () => {
    expect(rendered.startsWith('---\n')).toBe(true)

    for (const key of ['name:', 'description:', 'colors:', 'typography:', 'rounded:', 'spacing:', 'components:']) {
      expect(rendered).toContain(key)
    }

    expect(rendered).toContain(`name: ${PACKAGE_NAME}`)
  })

  it('injects the package name at both points, front matter and heading', () => {
    // Two points, two mechanisms: the front matter carries a static `name: TODO`
    // replaced by exact match (prettier destroys `{{ }}` inside front matter), the
    // heading an ordinary placeholder. Asserting only the first would ship a literal
    // `# Design — {{packageName}}` heading into every scaffolded file.
    expect(rendered).toContain(`# Design — ${PACKAGE_NAME}`)
    expect(rendered).not.toContain('name: TODO')
    expect(rendered).not.toContain('{{')
  })

  it('renders exactly 70 lines and ends with a single newline', () => {
    expect(rendered.split('\n')).toHaveLength(70)
    // Unlike the two block bodies this one is written as a whole file, so its single
    // trailing newline is part of the contract rather than an artefact.
    expect(rendered.endsWith('\n')).toBe(true)
    expect(rendered.endsWith('\n\n')).toBe(false)
  })

  it('renders the prose sections in spec order', () => {
    const sections = [
      'Overview',
      'Colors',
      'Typography',
      'Layout',
      'Elevation & Depth',
      'Shapes',
      'Components',
      "Do's and Don'ts",
    ]

    const positions = sections.map((section) => {
      return rendered.indexOf(`## ${section}`)
    })

    expect(
      positions.every((position) => {
        return position !== -1
      }),
    ).toBe(true)

    expect(
      [...positions].sort((a, b) => {
        return a - b
      }),
    ).toEqual(positions)
  })
})
