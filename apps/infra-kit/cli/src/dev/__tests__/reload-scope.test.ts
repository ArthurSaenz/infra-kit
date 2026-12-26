import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  canHotReload,
  describeStaleFiles,
  filesServedInPlace,
  matchesNewChildOnly,
  readHandlerEntries,
  resetHandlerEntryCache,
} from 'src/dev/reload-scope'

import { createTempTracker } from './fixtures'

const temp = createTempTracker()

afterEach(() => {
  temp.cleanup()
  // The entry memo is module-level and keyed by absolute path. Two fixtures never collide, but a test
  // that rewrites one app's serverless.yml within the same millisecond could read a stale mtime.
  resetHandlerEntryCache()
})

/** An app dir with a `serverless.yml` declaring `handler: <h>` for each entry, plus the compiled files. */
const makeApp = (handlers: string[]): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ik-reload-scope-'))

  temp.register(dir)

  const yml = ['service: t', 'functions:']

  for (const [i, h] of handlers.entries()) {
    yml.push(`  fn${i}:`, `    handler: ${h}`)
  }
  fs.writeFileSync(path.join(dir, 'serverless.yml'), `${yml.join('\n')}\n`)

  return fs.realpathSync(dir)
}

describe('readHandlerEntries', () => {
  it('resolves each serverless.yml handler to the .js file the runtime actually imports', () => {
    const app = makeApp(['dist/handler.ping', 'dist/controllers/orders.list'])

    expect([...readHandlerEntries(app)].sort()).toEqual(
      [path.join(app, 'dist', 'handler.js'), path.join(app, 'dist', 'controllers', 'orders.js')].sort(),
    )
  })

  it('returns an empty set when serverless.yml is missing or malformed', () => {
    const missing = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ik-reload-scope-')))

    temp.register(missing)
    expect(readHandlerEntries(missing).size).toBe(0)

    const broken = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ik-reload-scope-')))

    temp.register(broken)
    fs.writeFileSync(path.join(broken, 'serverless.yml'), 'functions: [unclosed\n')
    // Empty is the CONSERVATIVE answer: nothing is vouched for, so the runner warns rather than
    // claiming a reload it cannot back. A throw here would take the whole watch session down.
    expect(readHandlerEntries(broken).size).toBe(0)
  })

  it('re-reads after serverless.yml changes, so a route added mid-session is not missed', () => {
    const app = makeApp(['dist/handler.ping'])

    expect(readHandlerEntries(app).size).toBe(1)

    // A new route lands. The memo is keyed on mtime, so the next read must see it — bumping the
    // timestamp explicitly because a same-millisecond rewrite would otherwise be indistinguishable.
    fs.writeFileSync(
      path.join(app, 'serverless.yml'),
      'service: t\nfunctions:\n  a:\n    handler: dist/handler.ping\n  b:\n    handler: dist/extra.run\n',
    )

    const future = new Date(Date.now() + 2000)

    fs.utimesSync(path.join(app, 'serverless.yml'), future, future)

    expect(readHandlerEntries(app).has(path.join(app, 'dist', 'extra.js'))).toBe(true)
  })
})

describe('canHotReload', () => {
  it('is true for a handler entry file and false for anything it merely imports', () => {
    const app = makeApp(['dist/handler.ping'])

    // The one file a watch restart re-`import()`s.
    expect(canHotReload(path.join(app, 'dist', 'handler.js'), app)).toBe(true)

    // A service the handler imports: re-evaluated never, because Node's ESM registry already holds it.
    // This is the case that used to print `✅ Restarted` while serving stale code.
    expect(canHotReload(path.join(app, 'dist', 'services', 'products.js'), app)).toBe(false)
  })

  it('is false for a shared package dist file, which is never an entry of any app', () => {
    const app = makeApp(['dist/handler.ping'])

    expect(canHotReload(path.join(app, '..', 'packages', 'shared', 'dist', 'index.js'), app)).toBe(false)
  })
})

describe('describeStaleFiles', () => {
  it('names up to two basenames and collapses the rest into a count', () => {
    expect(describeStaleFiles(['/a/dist/x.js'])).toBe('x.js')
    expect(describeStaleFiles(['/a/dist/x.js', '/a/dist/y.js'])).toBe('x.js, y.js')
    expect(describeStaleFiles(['/a/dist/x.js', '/a/dist/y.js', '/a/dist/z.js'])).toBe('x.js, y.js (+1 more)')
  })
})

describe('filesServedInPlace', () => {
  const web = { appPath: '/r/apps/web/api', reloadsInPlace: false, ownsChild: true }
  const event = { appPath: '/r/apps/event/api', reloadsInPlace: true, ownsChild: false }
  const webFile = '/r/apps/web/api/dist/controllers_server/server.js'
  const eventFile = '/r/apps/event/api/dist/handler.js'
  const packageFile = '/r/packages/shared/dist/index.js'

  it('keeps nothing when no target reloads in place', () => {
    expect(filesServedInPlace([webFile, packageFile], [web])).toEqual([])
  })

  it('drops a replaced target’s own files in a mixed batch and keeps the rest', () => {
    expect(filesServedInPlace([webFile, eventFile, packageFile], [web, event])).toEqual([eventFile, packageFile])
  })

  it('keeps every file when every target reloads in place', () => {
    expect(filesServedInPlace([eventFile, packageFile], [event])).toEqual([eventFile, packageFile])
  })

  it('does not treat a sibling path with the same prefix as inside the target', () => {
    expect(filesServedInPlace(['/r/apps/web/api-2/dist/x.js'], [web, event])).toEqual(['/r/apps/web/api-2/dist/x.js'])
  })
})

describe('matchesNewChildOnly', () => {
  /** An app whose `serverless.yml` declares one entry, `dist/handler.js`. */
  const target = (name: string, ownsChild: boolean) => {
    const appPath = path.join(root, 'apps', name, 'api')

    fs.mkdirSync(appPath, { recursive: true })
    fs.writeFileSync(path.join(appPath, 'serverless.yml'), 'functions:\n  f:\n    handler: dist/handler.run\n')

    return { appPath, reloadsInPlace: true, ownsChild }
  }

  let root = ''

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'new-child-'))
  })

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true })
  })

  const always = (): boolean => {
    return true
  }

  const never = (): boolean => {
    return false
  }

  it('vouches for a Web Function file when the hook re-resolved an entry of the same package', () => {
    const mixed = target('mixed', true)
    const file = path.join(mixed.appPath, 'dist/controllers_server/server.js')

    expect(matchesNewChildOnly(file, [mixed], always)).toBe(true)
    expect(matchesNewChildOnly(file, [mixed, target('event', false)], always)).toBe(true)
  })

  it('vouches for nothing when the hook did nothing', () => {
    const mixed = target('mixed', true)

    expect(matchesNewChildOnly(path.join(mixed.appPath, 'dist/x.js'), [mixed], never)).toBe(false)
  })

  it('vouches for nothing when a boot-failed target re-resolved no entry', () => {
    const [recovered, failed] = [target('one', true), target('two', true)]

    const bustedUnder = (entry: string): boolean => {
      return entry.startsWith(recovered.appPath)
    }

    expect(matchesNewChildOnly('/r/packages/shared/dist/index.js', [recovered, failed], bustedUnder)).toBe(false)
  })

  it('vouches for a shared package only while no event target could have loaded it', () => {
    const file = path.join(root, 'packages/shared/dist/index.js')
    const mixed = target('mixed', true)

    expect(matchesNewChildOnly(file, [mixed], always)).toBe(true)
    expect(matchesNewChildOnly(file, [mixed, target('event', false)], always)).toBe(false)
  })

  it('never vouches for a file of an event package', () => {
    const event = target('event', false)

    expect(matchesNewChildOnly(path.join(event.appPath, 'dist/x.js'), [event], always)).toBe(false)
  })
})
