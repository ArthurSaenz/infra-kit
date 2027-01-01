import { describe, expect, it } from 'vitest'

import { flagPaths, matchesCheckConfig, outsideEditsText } from '../edit-scope'

const edited = (path: string) => {
  return { path, added: 1, removed: 1 }
}

describe('matchesCheckConfig', () => {
  it.each([
    'eslint-suppressions.json',
    'apps/a/eslint.config.js',
    'tsconfig.json',
    'packages/a/tsconfig.build.json',
    'vitest.config.ts',
    'vitest.setup.ts',
  ])('protects %s', (file) => {
    expect(matchesCheckConfig(file)).toBe(true)
  })

  it.each(['src/eslint.ts', 'tsconfig.ts', 'docs/vitest.md', 'eslint.config.js/readme.md'])(
    'leaves %s alone',
    (file) => {
      expect(matchesCheckConfig(file)).toBe(false)
    },
  )
})

describe('flagPaths', () => {
  it('flags the 7 deployment files of the merge that restructured organized-tours (travelist f51c3d09f1)', () => {
    const outside = [
      'apps/organized-tours-admin/api/deploy.ts',
      'apps/organized-tours-admin/ui/deploy.ts',
      'apps/organized-tours/api/deploy.ts',
      'apps/organized-tours/api/readme.md',
      'devops/terraform/infrastructure/src/cloudfront/organized-tours.tf',
      'devops/terraform/infrastructure/src/users/organized-tours-ci.tf',
      'infra-kit.deploy.ts',
      'packages/organized-tours-db/deploy.ts',
      'packages/organized-tours-db/readme.md',
      'packages/organized-tours-db/src/migrations/migrate-cli.ts',
    ].map(edited)

    expect(flagPaths(outside, [])).toHaveLength(7)
  })

  it.each(['apps/a/serverless.yml', 'apps/a/serverless.prod.yaml', '.github/workflows/ci.yml', 'package.json'])(
    'flags %s',
    (file) => {
      expect(flagPaths([edited(file)], [])).toEqual([{ path: file, why: expect.any(String) }])
    },
  )

  it('flags a deletion, and check configuration resolved inside a conflict, but not other conflicts', () => {
    expect(
      flagPaths([{ path: 'src/a.ts', added: 0, removed: 9, deleted: true }], ['eslint-suppressions.json', 'deploy.ts']),
    ).toEqual([
      { path: 'src/a.ts', why: 'deleted outside the conflicts' },
      { path: 'eslint-suppressions.json', why: 'check configuration resolved inside a conflict' },
    ])
  })

  it('does not flag ordinary code or a package manifest below the root', () => {
    expect(flagPaths([edited('src/a.ts'), edited('packages/a/package.json')], [])).toEqual([])
  })
})

describe('outsideEditsText', () => {
  const many = (count: number) => {
    return Array.from({ length: count }, (_, index) => {
      return edited(`src/f${index}.ts`)
    })
  }

  it('is empty when nothing outside the conflicts was edited', () => {
    expect(outsideEditsText([], [{ path: 'tsconfig.json', why: 'x' }])).toBe('')
  })

  it('lists 20 edits in full', () => {
    const lines = outsideEditsText(many(20), []).split('\n')

    expect(lines[0]).toBe('Edits outside conflicts (20):')
    expect(lines).toHaveLength(21)
  })

  it('cuts at 20, flagged first', () => {
    const outside = [...many(20), { path: 'gone.ts', added: 0, removed: 3, deleted: true }]
    const lines = outsideEditsText(outside, flagPaths(outside, [])).split('\n')

    expect(lines[0]).toBe('Edits outside conflicts (21):')
    expect(lines[1]).toBe('- gone.ts (deleted, flagged)')
    expect(lines[2]).toBe('- src/f0.ts (+1 -1)')
    expect(lines.at(-1)).toBe('… and 1 more')
    expect(lines).toHaveLength(22)
  })
})
