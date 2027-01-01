import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { resetAdoptionCache } from 'src/lib/agent-guidance'
import { resetInfraKitConfigCache } from 'src/lib/infra-kit-config'

import { audit, auditMcpTool } from '../audit'
import { captureLog } from './helpers/capture-log'

/**
 * The repo root `--all` / `--root` resolve to. Mocked rather than driven by a temp git repo
 * because `getProjectRoot` shells out through zx, whose `$` does not follow `process.chdir` —
 * a chdir'd fixture would silently audit THIS repo instead. Every other git-utils export
 * stays real.
 */
const projectRoot = vi.hoisted(() => {
  return { value: '' }
})

vi.mock('src/integrations/git', async (importOriginal) => {
  const actual = await importOriginal<typeof import('src/integrations/git')>()

  return {
    ...actual,
    getProjectRoot: async () => {
      return projectRoot.value
    },
  }
})

const tmpDirs: string[] = []

const makeTmpPackage = (config: string, packageJson: Record<string, unknown>): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-cmd-'))

  tmpDirs.push(dir)
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(packageJson))
  fs.writeFileSync(path.join(dir, 'infra-kit.config.ts'), config)

  return dir
}

// `audit --all` reads infra-kit.json for `audit.exclude`, and the config cache keys on mtimes only, so a
// workspace written in the same tick as the previous one would read that one's config.
beforeEach(() => {
  resetInfraKitConfigCache()
})

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()

    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('audit', () => {
  it('passes a package that satisfies its resolved rules', async () => {
    const dir = makeTmpPackage("export default { requiredScripts: ['build'], requiredFiles: ['package.json'] }", {
      name: '@x/ok',
      scripts: { build: 'ik-heavy -- tsc' },
      type: 'module',
    })

    const result = await audit({ cwd: dir })

    expect(result.structuredContent.allPassed).toBe(true)
    expect(result.structuredContent.packages[0]?.name).toBe('@x/ok')
  })

  it('fails a package missing infra-kit.config.ts', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-cmd-'))

    tmpDirs.push(dir)
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: '@x/no-config', type: 'module' }))

    const result = await audit({ cwd: dir })

    expect(result.structuredContent.allPassed).toBe(false)
  })

  it('collapses a passing audit to a single summary line', async () => {
    const dir = makeTmpPackage("export default { requiredScripts: ['build'], requiredFiles: ['package.json'] }", {
      name: '@x/quiet',
      type: 'module',
      scripts: { build: 'ik-heavy -- tsc' },
    })

    const lines = await captureLog(() => {
      return audit({ cwd: dir })
    })

    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(/^✅ audit passed — \d+ check(s?), 1 target$/u)
  })

  it('prints only the failing checks, plus the summary', async () => {
    const dir = makeTmpPackage('export default { requiredScripts: ["build"], requiredFiles: ["package.json"] }', {
      name: '@x/loud',
      type: 'module',
    })

    const lines = await captureLog(() => {
      return audit({ cwd: dir })
    })

    expect(
      lines.filter((line) => {
        return line.startsWith('[FAIL] ')
      }),
    ).toEqual(['[FAIL] @x/loud script:build: missing "build" in package.json scripts'])

    // Four checks: infra-kit.config.ts, agent-guidance, script:build, file:package.json.
    expect(lines.at(-1)).toBe('❌ audit failed — 1/4 checks, 1 target')
    expect(lines).toHaveLength(2)
  })

  it('fails an explicitly empty rule list, which would switch the check off', async () => {
    const dir = makeTmpPackage("export default { requiredScripts: [], requiredFiles: ['package.json'] }", {
      name: '@x/emptied',
      type: 'module',
    })

    const lines = await captureLog(async () => {
      const result = await audit({ cwd: dir })

      expect(result.structuredContent.allPassed).toBe(false)
      expect(result.structuredContent.warnCount).toBe(0)
      expect(result.structuredContent.packages[0]?.passed).toBe(false)
    })

    expect(lines[0]).toMatch(/^\[FAIL\] @x\/emptied empty-rules: infra-kit\.config\.ts sets requiredScripts: \[\]/u)
    expect(lines.at(-1)).toBe('❌ audit failed — 1/4 checks, 1 target')
    expect(lines).toHaveLength(2)
  })

  it('publishes warnCount 0 on a run with no warnings', async () => {
    const dir = makeTmpPackage("export default { requiredFiles: ['package.json'] }", {
      name: '@x/plain',
      type: 'module',
      scripts: { build: 'true', 'ts-check': 'true', 'eslint-check': 'true', 'prettier-check': 'x', test: 'true' },
    })

    const result = await audit({ cwd: dir })

    expect(result.structuredContent.warnCount).toBe(0)
  })
})

describe('mCP tool registration', () => {
  it('exposes the canonical `audit` tool', () => {
    expect(auditMcpTool.name).toBe('audit')
  })
})

/** A well-formed package block — what the adoption probe accepts as evidence. */
const PACKAGE_BLOCK = [
  '<!-- infra-kit:package:begin -->',
  '<!-- infra-kit:package:version 0.4.0 lib -->',
  '# @ws/pkg',
  '<!-- infra-kit:package:end -->',
].join('\n')

/** The ROOT block. Legitimate in the repo root's CLAUDE.md, a `foreign-block` inside a package. */
const ROOT_BLOCK = ['<!-- infra-kit:begin -->', 'root guidance', '<!-- infra-kit:end -->'].join('\n')

/* eslint-disable sonarjs/no-os-command-from-path -- hermetic test fixture drives the real `git` CLI */
/**
 * Make `dir` a git repo. `audit --root` reaches the project config loader, which shells out to
 * git inside the resolved project root, so a non-repo fixture root fails there rather than in
 * anything this suite is testing.
 */
const gitInit = (dir: string): void => {
  execFileSync('git', ['init', '--quiet'], { cwd: dir, stdio: 'ignore' })
}
/* eslint-enable sonarjs/no-os-command-from-path -- closes the block disabled above */

/**
 * A pnpm workspace with `packages/a` and `packages/b`. Realpath'd so the paths the adoption
 * probe reports match the ones the fixture wrote (macOS maps /var → /private/var).
 */
const makeWorkspace = (): string => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'audit-ws-')))

  tmpDirs.push(root)
  fs.writeFileSync(path.join(root, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n')

  fs.writeFileSync(
    path.join(root, 'package.json'),
    JSON.stringify({ name: 'ws-root', type: 'module', scripts: { build: 'true' } }),
  )

  // Marks the repo as an infra-kit project and carries the root audit rules. `envManagement` is the
  // one required key. The rule lists are minimal but never `[]`: an empty list is itself a failure.
  fs.writeFileSync(
    path.join(root, 'infra-kit.json'),
    JSON.stringify({
      envManagement: { provider: 'doppler', config: { name: 'ws-root' } },
      audit: { requiredScripts: ['build'], requiredFiles: ['package.json'], turbo: { requiredTasks: [] } },
    }),
  )

  for (const name of ['a', 'b']) {
    const dir = path.join(root, 'packages', name)

    fs.mkdirSync(dir, { recursive: true })

    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: `@ws/${name}`, type: 'module', scripts: { build: 'true' } }),
    )

    fs.writeFileSync(
      path.join(dir, 'infra-kit.config.ts'),
      "export default { requiredScripts: ['build'], requiredFiles: ['package.json'] }",
    )
  }

  gitInit(root)

  return root
}

type AuditResult = Awaited<ReturnType<typeof audit>>

/** Every `agent-guidance` check in an audit result, tagged with the package that produced it. */
const guidanceChecks = (result: AuditResult): { package: string; status: string; message: string }[] => {
  return result.structuredContent.packages.flatMap((pkg) => {
    return pkg.checks
      .filter((check) => {
        return check.name === 'agent-guidance'
      })
      .map((check) => {
        return { package: pkg.name, status: check.status, message: check.message }
      })
  })
}

/** The single `agent-guidance` check for one package name, or undefined when none was emitted. */
const guidanceFor = (result: AuditResult, packageName: string) => {
  return guidanceChecks(result).find((check) => {
    return check.package === packageName
  })
}

describe('audit — agent-guidance before adoption', () => {
  beforeEach(() => {
    resetAdoptionCache()
  })

  it('passes every package and names each state when no package carries a block', async () => {
    const root = makeWorkspace()

    // `a` has no CLAUDE.md at all; `b` has one carrying no infra-kit markers. Neither is evidence.
    fs.writeFileSync(path.join(root, 'packages/b/CLAUDE.md'), '# hand-written guidance\n')
    projectRoot.value = root

    const result = await audit({ all: true })

    expect(result.structuredContent.allPassed).toBe(true)

    expect(guidanceFor(result, '@ws/a')).toEqual({
      package: '@ws/a',
      status: 'pass',
      message: 'not yet adopted — CLAUDE.md missing — run: infra-kit audit --fix',
    })

    expect(guidanceFor(result, '@ws/b')?.status).toBe('pass')
    expect(guidanceFor(result, '@ws/b')?.message).toContain('not yet adopted — CLAUDE.md has no infra-kit block')
  })
})

describe('audit — agent-guidance after adoption', () => {
  beforeEach(() => {
    resetAdoptionCache()
  })

  it('fails only the package without a CLAUDE.md, naming the adopting package', async () => {
    const root = makeWorkspace()

    fs.writeFileSync(path.join(root, 'packages/a/CLAUDE.md'), PACKAGE_BLOCK)
    projectRoot.value = root

    const result = await audit({ all: true })

    expect(result.structuredContent.allPassed).toBe(false)

    expect(guidanceFor(result, '@ws/a')).toEqual({
      package: '@ws/a',
      status: 'pass',
      message: 'present (block from infra-kit 0.4.0, type lib)',
    })

    const failing = guidanceFor(result, '@ws/b')

    expect(failing?.status).toBe('fail')
    expect(failing?.message).toContain('CLAUDE.md missing')
    expect(failing?.message).toContain('infra-kit audit --fix')
    expect(failing?.message).toContain('packages/a/CLAUDE.md')
  })

  it('fails a package that carries the ROOT block instead of a package block', async () => {
    const root = makeWorkspace()

    fs.writeFileSync(path.join(root, 'packages/a/CLAUDE.md'), PACKAGE_BLOCK)
    fs.writeFileSync(path.join(root, 'packages/b/CLAUDE.md'), ROOT_BLOCK)
    projectRoot.value = root

    const result = await audit({ all: true })

    const failing = guidanceFor(result, '@ws/b')

    expect(failing?.status).toBe('fail')

    expect(failing?.message).toBe(
      'CLAUDE.md carries the ROOT infra-kit block (<!-- infra-kit:begin -->); a package needs the package block — run: infra-kit audit --fix',
    )
  })

  it('still reports agent-guidance when infra-kit.config.ts fails to load', async () => {
    const root = makeWorkspace()

    fs.writeFileSync(path.join(root, 'packages/a/CLAUDE.md'), PACKAGE_BLOCK)
    fs.writeFileSync(path.join(root, 'packages/b/infra-kit.config.ts'), 'export default { requiredScript: [] }')
    projectRoot.value = root

    const result = await audit({ all: true })

    const broken = result.structuredContent.packages.find((pkg) => {
      return pkg.name === '@ws/b'
    })

    expect(
      broken?.checks.map((check) => {
        return check.name
      }),
    ).toEqual(['infra-kit.config.ts', 'agent-guidance'])
  })
})

describe('audit --root — agent-guidance regression', () => {
  beforeEach(() => {
    resetAdoptionCache()
  })

  it('emits no agent-guidance check for the root, even in an adopted workspace', async () => {
    const root = makeWorkspace()

    fs.writeFileSync(path.join(root, 'packages/a/CLAUDE.md'), PACKAGE_BLOCK)
    // The root legitimately carries the ROOT pair; the package-scoped check would call it foreign.
    fs.writeFileSync(path.join(root, 'CLAUDE.md'), ROOT_BLOCK)
    projectRoot.value = root

    const result = await audit({ root: true })

    expect(
      result.structuredContent.packages.flatMap((pkg) => {
        return pkg.checks.map((check) => {
          return check.name
        })
      }),
    ).not.toContain('agent-guidance')

    expect(result.structuredContent.allPassed).toBe(true)
  })
})

describe('audit --root — rules from infra-kit.json', () => {
  beforeEach(() => {
    resetAdoptionCache()
    resetInfraKitConfigCache()
  })

  const writeProjectConfig = (root: string, extra: Record<string, unknown>): void => {
    fs.writeFileSync(
      path.join(root, 'infra-kit.json'),
      `${JSON.stringify({ envManagement: { provider: 'doppler', config: { name: 'ws-root' } }, ...extra }, null, 2)}\n`,
    )
  }

  const failedChecks = (result: AuditResult): string[] => {
    return result.structuredContent.packages.flatMap((pkg) => {
      return pkg.checks
        .filter((check) => {
          return check.status === 'fail'
        })
        .map((check) => {
          return check.name
        })
    })
  }

  it('enforces the audit block over the root baseline', async () => {
    const root = makeWorkspace()

    writeProjectConfig(root, {
      audit: { requiredScripts: ['qa'], requiredFiles: ['package.json'], turbo: { requiredTasks: [] } },
    })

    projectRoot.value = root

    const result = await audit({ root: true })

    expect(failedChecks(result)).toEqual(['script:qa'])
  })

  it('falls back to the root baseline without an audit block', async () => {
    const root = makeWorkspace()

    writeProjectConfig(root, {})
    projectRoot.value = root

    const result = await audit({ root: true })

    expect(failedChecks(result)).toContain('script:infra-kit-check')
    expect(failedChecks(result)).toContain('file:turbo.json')
  })

  it('fails a leftover root infra-kit.config.ts', async () => {
    const root = makeWorkspace()

    fs.writeFileSync(path.join(root, 'infra-kit.config.ts'), 'export default { requiredScripts: [] }')
    projectRoot.value = root

    const result = await audit({ root: true })

    expect(failedChecks(result)).toEqual(['infra-kit.config.ts'])
  })

  it('--fix moves the root config into infra-kit.json and deletes it', async () => {
    const root = makeWorkspace()

    writeProjectConfig(root, {})

    fs.writeFileSync(
      path.join(root, 'infra-kit.config.ts'),
      "export default () => ({ requiredScripts: ['build'], requiredFiles: ['package.json'], turbo: { requiredTasks: [] } })",
    )

    projectRoot.value = root

    const result = await audit({ root: true, fix: true })

    expect(fs.existsSync(path.join(root, 'infra-kit.config.ts'))).toBe(false)

    // `--fix --root` is where `$schema` and `configVersion` get stamped.
    expect(JSON.parse(fs.readFileSync(path.join(root, 'infra-kit.json'), 'utf8'))).toMatchObject({
      $schema: expect.stringMatching(/^https:\/\/unpkg\.com\/infra-kit@[^/]+\/dist\/infra-kit\.schema\.json$/u),
      configVersion: 1,
    })

    expect(JSON.parse(fs.readFileSync(path.join(root, 'infra-kit.json'), 'utf8')).audit).toEqual({
      requiredScripts: ['build'],
      requiredFiles: ['package.json'],
      turbo: { requiredTasks: [] },
    })

    expect(result.structuredContent.allPassed).toBe(true)
  })

  it('--fix refuses when infra-kit.json already has an audit block', async () => {
    const root = makeWorkspace()

    fs.writeFileSync(path.join(root, 'infra-kit.config.ts'), 'export default { requiredScripts: [] }')
    projectRoot.value = root

    const result = await audit({ root: true, fix: true })

    expect(fs.existsSync(path.join(root, 'infra-kit.config.ts'))).toBe(true)
    expect(result.structuredContent.fixed).toContainEqual({ path: path.join(root, 'infra-kit.json'), action: 'failed' })
  })

  it('--fix refuses keys that mean nothing at the root', async () => {
    const root = makeWorkspace()

    writeProjectConfig(root, {})
    fs.writeFileSync(path.join(root, 'infra-kit.config.ts'), "export default { type: 'lib' }")
    projectRoot.value = root

    const result = await audit({ root: true, fix: true })

    expect(fs.existsSync(path.join(root, 'infra-kit.config.ts'))).toBe(true)

    expect(result.structuredContent.fixed).toContainEqual({
      path: path.join(root, 'infra-kit.config.ts'),
      action: 'failed',
    })
  })
})

/**
 * The leftover-key line (plan §3.3, `ik audit --root`): report-only. A `.mcp.json` that still carries
 * the `infra-kit` key, whose entry now spawns a retired subcommand that exits at once, is a chore, not
 * a fault — a pass row, one info line, and the audit's verdict untouched. It is also never a `--fix`:
 * the deletion is a repo PR by hand.
 */
describe('audit --root — leftover .mcp.json key', () => {
  beforeEach(() => {
    resetAdoptionCache()
    // The preset/proxy checks read `infra-kit.json` through the cwd-keyed path cache; a previous
    // root audit's (now deleted) workspace would otherwise be served to this one.
    resetInfraKitConfigCache()
  })

  const legacyChecks = (result: Awaited<ReturnType<typeof audit>>): { status: string; message: string }[] => {
    return result.structuredContent.packages.flatMap((pkg) => {
      return pkg.checks.filter((check) => {
        return check.name === 'mcp:legacy-key'
      })
    })
  }

  it('reports a stale infra-kit key as a pass row and an info line, and keeps the audit green', async () => {
    const root = makeWorkspace()
    const mcp = `{\n  "mcpServers": {\n    "infra-kit": { "type": "stdio", "command": "infra-kit", "args": ["mcp"] }\n  }\n}\n`

    fs.writeFileSync(path.join(root, '.mcp.json'), mcp)
    projectRoot.value = root

    let result: Awaited<ReturnType<typeof audit>> | undefined

    const lines = await captureLog(async () => {
      result = await audit({ root: true })
    })

    expect(result?.structuredContent.allPassed).toBe(true)
    expect(legacyChecks(result!)).toHaveLength(1)
    expect(legacyChecks(result!)[0]?.status).toBe('pass')
    expect(legacyChecks(result!)[0]?.message).toContain('no longer serves an MCP server')
    expect(legacyChecks(result!)[0]?.message).toContain('spawns a retired subcommand that exits immediately')
    expect(legacyChecks(result!)[0]?.message).toContain('Delete the "infra-kit" entry by hand')

    expect(
      lines.filter((line) => {
        return line.includes('mcp:legacy-key')
      }),
    ).toHaveLength(1)

    expect(lines.at(-1)).toMatch(/^✅ audit passed/)
  })

  it('emits nothing when the key is gone, and never fixes the file', async () => {
    const root = makeWorkspace()
    const mcp = `{\n  "mcpServers": {\n    "linear-server": { "type": "http", "url": "https://mcp.linear.app/mcp" }\n  }\n}\n`

    fs.writeFileSync(path.join(root, '.mcp.json'), mcp)
    projectRoot.value = root

    const result = await audit({ root: true })

    expect(legacyChecks(result)).toHaveLength(0)
    expect(fs.readFileSync(path.join(root, '.mcp.json'), 'utf-8')).toBe(mcp)
  })

  it('never touches a stale key under --fix', async () => {
    const root = makeWorkspace()
    const mcp = `{\n  "mcpServers": {\n    "infra-kit": { "type": "stdio", "command": "infra-kit", "args": ["mcp"] }\n  }\n}\n`

    fs.writeFileSync(path.join(root, '.mcp.json'), mcp)
    projectRoot.value = root

    await audit({ root: true, fix: true })

    expect(fs.readFileSync(path.join(root, '.mcp.json'), 'utf-8')).toBe(mcp)
  })
})

describe('audit — per-package shape (no flags)', () => {
  beforeEach(() => {
    resetAdoptionCache()
  })

  it('walks up to the workspace root to resolve adoption, in both states', async () => {
    const root = makeWorkspace()
    const packageB = path.join(root, 'packages/b')

    const before = await audit({ cwd: packageB })

    expect(before.structuredContent.allPassed).toBe(true)

    expect(guidanceFor(before, '@ws/b')?.message).toBe(
      'not yet adopted — CLAUDE.md missing — run: infra-kit audit --fix',
    )

    fs.writeFileSync(path.join(root, 'packages/a/CLAUDE.md'), PACKAGE_BLOCK)
    resetAdoptionCache()

    const after = await audit({ cwd: packageB })

    expect(after.structuredContent.allPassed).toBe(false)
    expect(guidanceFor(after, '@ws/b')?.message).toContain('packages/a/CLAUDE.md')
  })
})

describe('audit — the MCP surface cannot mutate the repo', () => {
  beforeEach(() => {
    resetAdoptionCache()
  })

  /**
   * The barrier is the input schema, not a runtime guard: `fix` is simply not expressible in an
   * MCP call. The MCP boundary auto-confirms every tool invocation, so a writing flag one key
   * away from an agent is a writing flag an agent will eventually use.
   */
  it('accepts only the two scope flags, so `fix` and `design` are not expressible', () => {
    expect(Object.keys(auditMcpTool.inputSchema).sort()).toEqual(['all', 'root'])
  })

  it('creates no CLAUDE.md when invoked through the MCP handler', async () => {
    const root = makeWorkspace()

    projectRoot.value = root

    await auditMcpTool.handler({ all: true, confirmedCommand: false })

    for (const name of ['a', 'b']) {
      expect(fs.existsSync(path.join(root, 'packages', name, 'CLAUDE.md')), `packages/${name}`).toBe(false)
    }
  })

  it('returns no `fixed` field, so the documented output schema stays accurate', async () => {
    const root = makeWorkspace()

    projectRoot.value = root

    const result = await auditMcpTool.handler({ all: true, confirmedCommand: false })

    expect('fixed' in (result.structuredContent ?? {})).toBe(false)
  })
})

describe('audit --all — infra-kit.json audit.exclude', () => {
  beforeEach(() => {
    resetAdoptionCache()
    resetInfraKitConfigCache()
  })

  /** {@link makeWorkspace} with `packages/b` excluded, and no infra-kit.config.ts in it to prove it is never read. */
  const makeExcludingWorkspace = (): string => {
    const root = makeWorkspace()
    const configPath = path.join(root, 'infra-kit.json')
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8')) as { audit: Record<string, unknown> }

    fs.writeFileSync(configPath, JSON.stringify({ ...config, audit: { ...config.audit, exclude: ['packages/b'] } }))
    fs.rmSync(path.join(root, 'packages', 'b', 'infra-kit.config.ts'))
    projectRoot.value = root

    return root
  }

  it('skips the excluded package, lists it, and prints one line with the count', async () => {
    makeExcludingWorkspace()

    let result: AuditResult | undefined

    const lines = await captureLog(async () => {
      result = await audit({ all: true })
    })

    expect(result?.structuredContent.allPassed).toBe(true)

    expect(
      result?.structuredContent.packages.map((pkg) => {
        return pkg.name
      }),
    ).toEqual(['@ws/a'])

    expect(result?.structuredContent.excluded).toEqual(['packages/b'])
    expect(lines).toContain('1 package excluded by infra-kit.json audit.exclude')
  })

  it('writes no guidance block into an excluded package under --fix', async () => {
    const root = makeExcludingWorkspace()

    await captureLog(() => {
      return audit({ all: true, fix: true })
    })

    expect(fs.existsSync(path.join(root, 'packages', 'a', 'CLAUDE.md'))).toBe(true)
    expect(fs.existsSync(path.join(root, 'packages', 'b', 'CLAUDE.md'))).toBe(false)
  })

  it('publishes an empty `excluded` on an --all run that excludes nothing, and none outside --all', async () => {
    projectRoot.value = makeWorkspace()

    expect((await audit({ all: true })).structuredContent.excluded).toEqual([])
    expect('excluded' in (await audit({ root: true })).structuredContent).toBe(false)
  })
})

describe('audit --root — claude hooks stay dormant in a legacy-only repo (AC7)', () => {
  beforeEach(() => {
    resetAdoptionCache()
    resetInfraKitConfigCache()
  })

  const LEGACY_SETTINGS = `${JSON.stringify(
    {
      hooks: {
        PreToolUse: [
          {
            matcher: 'Bash',
            hooks: [{ type: 'command', command: 'node "$CLAUDE_PROJECT_DIR"/.claude/hooks/bash-guard.mjs' }],
          },
        ],
        SessionStart: [
          { hooks: [{ type: 'command', command: 'node "$CLAUDE_PROJECT_DIR"/.claude/hooks/setup-env.mjs' }] },
        ],
      },
    },
    null,
    2,
  )}\n`

  const rootAudit = async (vendorTarget: boolean, withLegacyHooks: boolean) => {
    const root = makeWorkspace()

    if (vendorTarget) {
      const configPath = path.join(root, 'infra-kit.json')
      const config = JSON.parse(fs.readFileSync(configPath, 'utf8')) as Record<string, unknown>

      fs.writeFileSync(configPath, JSON.stringify({ ...config, vendorTarget: { modules: [] } }))
    }

    if (withLegacyHooks) {
      fs.mkdirSync(path.join(root, '.claude/hooks'), { recursive: true })
      fs.writeFileSync(path.join(root, '.claude/settings.json'), LEGACY_SETTINGS)
    }

    projectRoot.value = root

    return { root, result: await audit({ root: true }) }
  }

  it.each([
    ['a vendor target', true],
    ['a source', false],
  ])('in %s: no claude-hooks row, and the same verdict as the same repo without hooks', async (_label, target) => {
    const bare = await rootAudit(target, false)
    const legacy = await rootAudit(target, true)

    expect(
      legacy.result.structuredContent.packages.map((pkg) => {
        return pkg.name
      }),
    ).not.toContain('claude-hooks')

    expect(legacy.result.structuredContent.allPassed).toBe(bare.result.structuredContent.allPassed)
    expect(legacy.result.structuredContent.packages).toEqual(bare.result.structuredContent.packages)
    expect(fs.readFileSync(path.join(legacy.root, '.claude/settings.json'), 'utf8')).toBe(LEGACY_SETTINGS)
    expect(fs.readdirSync(path.join(legacy.root, '.claude/hooks'))).toEqual([])
  })
})
