/**
 * Pins the RESOLVED `no-restricted-imports` options, because this repo's eslint config has already
 * lost a rule to silent replacement once.
 *
 * Flat config does not merge rule options: when two config objects both set `no-restricted-imports`
 * and both match a file, the later one REPLACES the earlier wholesale. A zx-`question` fence was
 * added with `files: ['src/**\/*.ts']` — a strict superset of the machine-path globs — and thereby
 * deleted the entire ink/react boundary for every `.ts` file under `src/`. Nothing failed: a rule
 * that stops existing emits no error, `pnpm run qa` stayed green, and the hand-maintained allowlist
 * in `tui/__tests__/no-react-boundary.test.ts` covers nine named files rather than sweeping.
 *
 * Asserting on the resolved config is the only thing that catches that class, so it is asserted
 * here rather than trusted to review.
 */
import { ESLint } from 'eslint'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const PROJECT = path.resolve(__dirname, '../..')

const eslint = new ESLint({ cwd: PROJECT })

const restrictedFor = async (file: string): Promise<{ names: string[]; groups: string[] }> => {
  const config = await eslint.calculateConfigForFile(path.join(PROJECT, file))

  const [, options] = (config?.rules?.['no-restricted-imports'] ?? []) as [
    unknown,
    { paths?: { name: string }[]; patterns?: { group: string[] }[] } | undefined,
  ]

  return {
    names: (options?.paths ?? []).map((entry) => {
      return entry.name
    }),
    groups: (options?.patterns ?? []).flatMap((entry) => {
      return entry.group
    }),
  }
}

/**
 * 30s, against a default of 5s. Do NOT tune this down.
 *
 * The first `calculateConfigForFile` pays a one-time ~1048ms cold resolution of the whole flat
 * config — `@wl/eslint-config` pulls in typescript-eslint, sonarjs and unicorn. Every call after it
 * is ~35ms, so the budget is dominated by that single cold load, NOT by the number of assertions.
 * In isolation the file runs in ~1.2s; under the full suite it competes for CPU with the
 * process-spawning dev-server and turbo tests and was measured at 6504ms — over the default, which
 * made `pnpm run qa` intermittently red.
 *
 * Reusing one `ESLint` instance does NOT fix this (measured: 34ms reused vs 35ms fresh) — the cold
 * load happens once per process either way. A timeout is the right lever; a refactor is not.
 */
const COLD_CONFIG_LOAD_BUDGET_MS = 30_000

describe('eslint no-restricted-imports survives config composition', () => {
  it(
    'keeps BOTH the no-React boundary and the zx fence on a machine path',
    async () => {
      // The exact file the regression made unguarded.
      const { names, groups } = await restrictedFor('src/commands/release-create/release-create.ts')

      expect(names).toContain('react')
      expect(names).toContain('ink')
      expect(names).toContain('zx')
      expect(groups).toContain('src/tui')
    },
    COLD_CONFIG_LOAD_BUDGET_MS,
  )

  it(
    'applies the zx fence outside the machine paths too',
    async () => {
      const { names } = await restrictedFor('src/dev/dev-server.ts')

      expect(names).toContain('zx')
    },
    COLD_CONFIG_LOAD_BUDGET_MS,
  )

  it(
    'does not apply the no-React boundary to the TUI itself',
    async () => {
      // The other direction: `src/tui/*` legitimately imports ink and react, so the fences must not
      // have widened onto it. Guards the opposite failure from the one above — an over-broad
      // `ignores`/`files` edit that makes the TUI unbuildable rather than unguarded.
      const { names } = await restrictedFor('src/tui/boot.tsx')

      expect(names).not.toContain('react')
      expect(names).not.toContain('ink')
    },
    COLD_CONFIG_LOAD_BUDGET_MS,
  )
})

describe('eslint layer boundary composes with the no-React boundary', () => {
  it(
    'resolves BOTH @ik/layer-imports and the src/tui ban on a command file',
    async () => {
      const config = await eslint.calculateConfigForFile(path.join(PROJECT, 'src/commands/setup/setup.ts'))
      const [severity, options] = (config?.rules?.['@ik/layer-imports'] ?? []) as [unknown, Record<string, unknown>]

      // Severity resolves to 2 (`error`); a `warn` here would let a cross-layer import ship.
      expect(severity).toBe(2)

      expect(options).toEqual({
        layers: [['lib', 'integrations'], ['dev'], ['tui'], ['commands'], ['entry']],
        rootAlias: 'src',
        isolate: ['commands'],
      })

      const { groups } = await restrictedFor('src/commands/setup/setup.ts')

      expect(groups).toContain('src/tui')
    },
    COLD_CONFIG_LOAD_BUDGET_MS,
  )

  it(
    'applies the layer boundary below the machine paths too',
    async () => {
      const config = await eslint.calculateConfigForFile(path.join(PROJECT, 'src/dev/dev-server.ts'))

      expect(config?.rules?.['@ik/layer-imports']?.[0]).toBe(2)
    },
    COLD_CONFIG_LOAD_BUDGET_MS,
  )
})

describe('eslint import-cycle ban', () => {
  it.each(['src/lib/release-utils/release-utils.ts', 'src/integrations/gh/index.ts', 'src/tui/boot.tsx'])(
    'is an error on %s, with the module folders listed',
    async (file) => {
      const config = await eslint.calculateConfigForFile(path.join(PROJECT, file))

      expect(config?.rules?.['@ik/no-import-cycle']).toEqual([
        2,
        { modules: ['lib', 'integrations', 'commands'], rootAlias: 'src' },
      ])
    },
    COLD_CONFIG_LOAD_BUDGET_MS,
  )
})

describe('eslint service boundary', () => {
  const COMMAND = 'src/commands/release-create/a-new-file.ts'
  const ADAPTER = 'src/integrations/gh/a-new-file.ts'

  /** The `ts/no-restricted-imports` findings for `code` as if it were the file at `file`. */
  const findings = async (file: string, code: string): Promise<number> => {
    const [result] = await eslint.lintText(code, { filePath: path.join(PROJECT, file) })

    return (result?.messages ?? []).filter((message) => {
      return message.ruleId === 'ts/no-restricted-imports' && message.severity === 2
    }).length
  }

  it(
    'composes with the no-React boundary on a command file',
    async () => {
      const file = 'src/commands/release-create/release-create.ts'
      const config = await eslint.calculateConfigForFile(path.join(PROJECT, file))
      const { names, groups } = await restrictedFor(file)

      expect(config?.rules?.['ts/no-restricted-imports']?.[0]).toBe(2)
      expect(names).toEqual(expect.arrayContaining(['ink', 'react', 'zx']))
      expect(groups).toContain('src/tui')
    },
    COLD_CONFIG_LOAD_BUDGET_MS,
  )

  it.each([
    "import { $ } from 'zx'\n\nvoid $\n",
    "import * as zx from 'zx'\n\nvoid zx\n",
    "import 'zx/globals'\n",
    "import { $ } from 'zx/core'\n\nvoid $\n",
    "import { spawn } from 'node:child_process'\n\nvoid spawn\n",
    "import { spawn } from 'child_process'\n\nvoid spawn\n",
  ])(
    'bans %j in a command and allows it in an adapter',
    async (code) => {
      expect(await findings(COMMAND, code)).toBeGreaterThan(0)
      expect(await findings(ADAPTER, code)).toBe(0)
    },
    COLD_CONFIG_LOAD_BUDGET_MS,
  )

  it.each([
    "import { cd } from 'zx'\n\nvoid cd\n",
    "import type { ChildProcess } from 'node:child_process'\n\nexport type Child = ChildProcess\n",
    "import { getReleasePRs } from 'src/integrations/gh'\n\nvoid getReleasePRs\n",
  ])(
    'allows %j in a command',
    async (code) => {
      expect(await findings(COMMAND, code)).toBe(0)
    },
    COLD_CONFIG_LOAD_BUDGET_MS,
  )

  // `launch-script.ts` may spawn, and `cut-release.ts` still waits for its adapter: neither may name Jira.
  it.each([COMMAND, 'src/dev/launch-script.ts', 'src/commands/release-create/cut-release.ts'])(
    'bans Jira in %s, types and leaves included, and allows the release tracker',
    async (file) => {
      expect(await findings(file, "import { a } from 'src/integrations/jira'\n\nvoid a\n")).toBe(1)
      expect(await findings(file, "import { a } from 'src/integrations/jira/api'\n\nvoid a\n")).toBeGreaterThan(0)

      expect(
        await findings(file, "import type { JiraConfig } from 'src/integrations/jira'\n\nexport type C = JiraConfig\n"),
      ).toBe(1)

      expect(await findings(file, "import { a } from 'src/integrations/release-tracker'\n\nvoid a\n")).toBe(0)
    },
    COLD_CONFIG_LOAD_BUDGET_MS,
  )

  it.each([COMMAND, ADAPTER, 'src/dev/launch-script.ts'])(
    'bans an import past an adapter index in %s',
    async (file) => {
      expect(await findings(file, "import { a } from 'src/integrations/gh/pr-status'\n\nvoid a\n")).toBe(1)
      expect(await findings(file, "import { a } from '../../integrations/gh/pr-status'\n\nvoid a\n")).toBe(1)
      expect(await findings(file, "import { a } from 'src/integrations/gh'\n\nvoid a\n")).toBe(0)
    },
    COLD_CONFIG_LOAD_BUDGET_MS,
  )

  it(
    'leaves the spawn import of an exempt file alone',
    async () => {
      const code = "import { exec } from 'node:child_process'\n\nvoid exec\n"

      expect(await findings('src/dev/launch-script.ts', code)).toBe(0)
    },
    COLD_CONFIG_LOAD_BUDGET_MS,
  )
})
