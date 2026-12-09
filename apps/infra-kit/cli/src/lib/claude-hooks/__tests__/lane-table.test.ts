import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import {
  LANE_NAMES,
  LANE_TABLE,
  SUBAGENT_QA_TIMEOUT_S,
  canonicalJson,
  hooksBlockDigest,
  laneCommand,
  laneSpec,
  ownedHooksBlock,
} from '../lane-table'
import { buildIkHook, cleanupHarness, runIkHook } from './helpers/hook-harness'

/** Verbatim from plan §4 ("exact generated text, before JSON escaping"). */
const BASH_DEPLOY_GUARD = `if command -v node >/dev/null 2>&1; then node "$CLAUDE_PROJECT_DIR"/.claude/hooks/ik-hook-launcher.mjs bash-deploy; s=$?; else s=127; fi; [ "$s" = 0 ] || [ "$s" = 2 ] || { printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"infra-kit deploy guard could not run (node or launcher exit %s) - failing closed. Runbook: .claude/hooks/README.md"}}\\n' "$s"; exit 0; }; exit "$s"`
const EDIT_PROTECT_GUARD = `if command -v node >/dev/null 2>&1; then node "$CLAUDE_PROJECT_DIR"/.claude/hooks/ik-hook-launcher.mjs edit-protect; s=$?; else s=127; fi; [ "$s" = 0 ] || [ "$s" = 2 ] || { printf 'infra-kit edit guard could not run (node or launcher exit %s) - failing closed. Runbook: .claude/hooks/README.md\\n' "$s" >&2; exit 2; }; exit "$s"`

let entryPath = ''

beforeAll(async () => {
  ;({ entryPath } = await buildIkHook())
}, 60_000)

afterAll(() => {
  cleanupHarness()
})

describe('lane table', () => {
  it('lists every lane exactly once, in LANE_NAMES order', () => {
    expect(
      LANE_TABLE.map((spec) => {
        return spec.name
      }),
    ).toEqual([...LANE_NAMES])
  })

  it('keeps bash-deploy and edit-protect the only closed lanes', () => {
    expect(
      LANE_TABLE.filter((spec) => {
        return spec.direction === 'closed'
      }).map((spec) => {
        return spec.name
      }),
      'a new lane enters open: an older CLI answers it with 64, which would deny every call on a closed lane',
    ).toEqual(['bash-deploy', 'edit-protect'])
  })

  it('`ik-hook --lanes` prints exactly the table', () => {
    const result = runIkHook(entryPath, ['--lanes'])

    expect(result.status).toBe(0)
    expect(result.stdout).toBe(`${LANE_NAMES.join('\n')}\n`)
  })
})

describe('settings commands', () => {
  it('emits the plan §4 sh guard for bash-deploy, byte for byte', () => {
    expect(laneCommand(laneSpec('bash-deploy'))).toBe(BASH_DEPLOY_GUARD)
  })

  it('emits the plan §4 sh guard for edit-protect, byte for byte', () => {
    expect(laneCommand(laneSpec('edit-protect'))).toBe(EDIT_PROTECT_GUARD)
  })

  it.each(['bash-advise', 'edit-check', 'subagent-qa'] as const)('spawns open lane %s directly', (lane) => {
    expect(laneCommand(laneSpec(lane))).toBe(`ik-hook ${lane}`)
  })
})

describe('owned hooks block', () => {
  it('groups by event and matcher, in table order, with the lane timeouts', () => {
    expect(ownedHooksBlock()).toEqual({
      PreToolUse: [
        {
          matcher: 'Bash',
          hooks: [
            { type: 'command', command: BASH_DEPLOY_GUARD },
            { type: 'command', command: 'ik-hook bash-advise' },
          ],
        },
        { matcher: 'Edit|Write', hooks: [{ type: 'command', command: EDIT_PROTECT_GUARD }] },
      ],
      PostToolUse: [
        { matcher: 'Edit|Write', hooks: [{ type: 'command', command: 'ik-hook edit-check', timeout: 90 }] },
      ],
      SubagentStop: [{ hooks: [{ type: 'command', command: 'ik-hook subagent-qa', timeout: 1800 }] }],
    })
  })

  // AC 8: the generated entry carries the one constant the gate also budgets from.
  it('writes the subagent-qa entry with the 1800 s constant', () => {
    expect(SUBAGENT_QA_TIMEOUT_S).toBe(1800)
    expect(ownedHooksBlock().SubagentStop?.[0]?.hooks[0]?.timeout).toBe(SUBAGENT_QA_TIMEOUT_S)
  })

  it('has no SessionStart entry (S-6)', () => {
    expect(Object.keys(ownedHooksBlock())).not.toContain('SessionStart')
  })

  it('digests independently of key order, so a hand-formatted settings.json hashes the same', () => {
    const reordered = JSON.parse(
      JSON.stringify(ownedHooksBlock(), (_key, value: unknown) => {
        if (typeof value !== 'object' || value === null || Array.isArray(value)) return value

        return Object.fromEntries(Object.entries(value).reverse())
      }),
    ) as ReturnType<typeof ownedHooksBlock>

    expect(canonicalJson(reordered)).toBe(canonicalJson(ownedHooksBlock()))
    expect(hooksBlockDigest(reordered)).toBe(hooksBlockDigest())
  })

  it('changes the digest when an entry changes or moves', () => {
    const edited = ownedHooksBlock()

    edited.PreToolUse![0]!.hooks.reverse()

    expect(hooksBlockDigest(edited), 'array order is run order and must be covered').not.toBe(hooksBlockDigest())
    expect(hooksBlockDigest()).toMatch(/^[0-9a-f]{64}$/)
  })
})

describe('lane table docs', () => {
  // The README map is where a person looks first; a lane missing there, or one documented but gone,
  // sends them to the wrong fail direction.
  it('documents exactly the lane table in the README map, one row per lane', () => {
    const readme = readFileSync(resolve(import.meta.dirname, '../README.md'), 'utf8')
    const map = /\n## The map\n([\s\S]*?)\n## /.exec(readme)?.[1] ?? ''

    const documented = [...map.matchAll(/^\|\s*`([\w-]+)`\s*\|/gm)].map((match) => {
      return match[1]
    })

    expect(documented).toEqual([...LANE_NAMES])
  })
})
