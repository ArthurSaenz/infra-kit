import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  DistChanges,
  MAX_REPEATED_REWRITES,
  hasNoRuntimeCode,
  matchesBuildByproduct,
  withRuntimeCode,
} from 'src/dev/dist-changes'
import type { LoadOverlap } from 'src/dev/dist-changes'

import { createTempTracker } from './fixtures'

const temp = createTempTracker()
let dist = ''
let changes: DistChanges

const file = (name: string): string => {
  return path.join(dist, name)
}

const write = (name: string, text: string): string => {
  fs.mkdirSync(path.dirname(file(name)), { recursive: true })
  fs.writeFileSync(file(name), text)

  return file(name)
}

/** The files `app` would load anew, as the runner asks at each burst. */
const changed = (app = 'app'): string[] => {
  return changes.changedFiles(app, changes.snapshot([dist]), [dist])
}

/** One load of `app`, with `during` happening after its snapshot and before it has loaded. */
const load = (during = (): void => {}, app = 'app'): LoadOverlap => {
  changes.recordLoad(app, changes.snapshot([dist]))
  during()

  return changes.settleLoad(app, [dist])
}

const NOTHING: LoadOverlap = { recheck: [], gaveUp: [] }

beforeEach(() => {
  dist = path.join(temp.register(fs.mkdtempSync(path.join(os.tmpdir(), 'ik-dist-'))), 'dist')
  changes = new DistChanges()
  write('a.js', 'A')
  write('b.js', 'B')
  load()
})

afterEach(() => {
  temp.cleanup()
})

describe('hasNoRuntimeCode', () => {
  it.each([
    ['x.test.js', true],
    ['x.test.d.ts', true],
    ['__tests__/helper.js', true],
    ['deep/__tests__/nested/helper.js', true],
    ['_fixtures.js', true],
    ['index.d.ts', true],
    ['index.d.mts', true],
    ['index.js', false],
    ['testing.js', false],
    ['contest/index.js', false],
    ['fixtures.js', false],
    ['data.json', false],
  ])('%s → %s', (name, expected) => {
    expect(hasNoRuntimeCode(path.join('/r/dist', name), '/r/dist')).toBe(expected)
  })

  it('reads only the path inside dist, so a repo that lives under __tests__ still restarts', () => {
    expect(hasNoRuntimeCode('/x/__tests__/repo/dist/index.js', '/x/__tests__/repo/dist')).toBe(false)
  })

  it('knows build by-products', () => {
    expect(matchesBuildByproduct('/r/dist/a.js.map')).toBe(true)
    expect(matchesBuildByproduct('/r/dist/x.tsbuildinfo')).toBe(true)
    expect(matchesBuildByproduct('/r/dist/a.js')).toBe(false)
  })
})

describe('withRuntimeCode', () => {
  it('drops tests and declarations, and keeps a file outside every dist', () => {
    const outside = path.join(path.dirname(dist), 'other.js')

    expect(withRuntimeCode([file('a.js'), file('a.test.js'), file('a.d.ts'), outside], [dist])).toEqual([
      file('a.js'),
      outside,
    ])
  })
})

describe('changedFiles', () => {
  it('is empty for a rewrite with the same bytes, also as unlink and add', () => {
    write('a.js', 'A')
    fs.rmSync(file('b.js'))
    write('b.js', 'B')

    expect(changed()).toEqual([])
  })

  it('names a changed, a new and a deleted file until the next load', () => {
    write('a.js', 'A2')
    write('new.js', 'N')
    fs.rmSync(file('b.js'))

    expect(changed().sort()).toEqual([file('a.js'), file('b.js'), file('new.js')])

    load()
    expect(changed()).toEqual([])
  })

  it('names the way back to the first version too', () => {
    write('a.js', 'A2')
    load()
    write('a.js', 'A')

    expect(changed()).toEqual([file('a.js')])
  })

  it('names the way back after a load that read a write nobody had reported yet', () => {
    // The burst was about `b.js`; `a.js` changed just before the load, and its event came after its way back.
    write('b.js', 'B2')
    write('a.js', 'A2')
    load()
    write('a.js', 'A')

    expect(changed()).toEqual([file('a.js')])
  })

  it('counts per app', () => {
    load(undefined, 'other')
    write('a.js', 'A2')
    load()

    expect(changed()).toEqual([])
    expect(changed('other')).toEqual([file('a.js')])
  })

  it('names every file for an app that never loaded', () => {
    expect(changed('new')).toEqual([file('a.js'), file('b.js')])
  })

  it('ignores tests, declarations and directories it was not asked about', () => {
    write('a.test.js', 'T')
    write('a.d.ts', 'D')
    write('a.js', 'A2')

    expect(changes.changedFiles('app', changes.snapshot([dist]), [path.join(dist, 'elsewhere')])).toEqual([])
    expect(changed()).toEqual([file('a.js')])
  })

  it('sees two writes within one tick of the file clock', () => {
    write('a.js', 'A2')

    const { ctimeMs } = fs.statSync(file('a.js'))

    load()

    // The kernel's clock cannot be stopped, so the second write only has to be as quick as a build is.
    write('a.js', 'A3')

    expect(fs.statSync(file('a.js')).ctimeMs - ctimeMs).toBeLessThan(100)
    expect(changed()).toEqual([file('a.js')])
  })
})

describe('settleLoad', () => {
  it('finds nothing when nothing was written', () => {
    expect(load()).toEqual(NOTHING)
  })

  it('finds a file that went A → B → A during the load, and counts it as changed for one more load', () => {
    const overlap = load(() => {
      write('b.js', 'B2')
      write('b.js', 'B')
    })

    expect(overlap).toEqual({ recheck: [file('b.js')], gaveUp: [] })
    expect(changed()).toEqual([file('b.js')])

    expect(load()).toEqual(NOTHING)
    expect(changed()).toEqual([])
  })

  it('finds a file that appeared and one that went, and settles after one more load', () => {
    const overlap = load(() => {
      write('new.js', 'N')
      fs.rmSync(file('b.js'))
    })

    expect(overlap).toEqual({ recheck: [file('b.js'), file('new.js')], gaveUp: [] })
    expect(changed().sort()).toEqual([file('b.js'), file('new.js')])
    expect(load()).toEqual(NOTHING)
    expect(changed()).toEqual([])
  })

  it('gives up, and says so, on a file every load overlaps with a rewrite of the same bytes', () => {
    const rewrite = (): void => {
      write('a.js', 'A')
    }

    for (let round = 0; round < MAX_REPEATED_REWRITES; round++) {
      expect(load(rewrite)).toEqual({ recheck: [file('a.js')], gaveUp: [] })
    }

    expect(load(rewrite)).toEqual({ recheck: [], gaveUp: [file('a.js')] })
    expect(changed()).toEqual([])

    // One quiet load, and the count starts again.
    load()
    expect(load(rewrite)).toEqual({ recheck: [file('a.js')], gaveUp: [] })
  })

  it('never gives up on a file whose bytes really changed', () => {
    for (let round = 0; round < MAX_REPEATED_REWRITES + 3; round++) {
      const overlap = load(() => {
        write('a.js', `A${round}`)
      })

      expect(overlap).toEqual({ recheck: [file('a.js')], gaveUp: [] })
    }
  })
})
