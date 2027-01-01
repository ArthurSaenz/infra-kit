// Vitest setup file for node environment
import path from 'node:path'
import process from 'node:process'
import { vi } from 'vitest'

// Tripwire — applies to EVERY test file (wired at vitest.config.ts `setupFiles`).
//
// The entry-boundary bootstrap `ensureUserProjectConfig()` (src/lib/config-bootstrap) writes to
// ~/.infra-kit/projects/<repo>/, and it runs on the CLI preAction hook and the MCP tool-call
// boundary. No test may ever touch the developer's REAL $HOME, so the kill switch is armed globally
// here.
//
// Layering, deliberately: the switch guards the GATED wrapper only. The ungated primitive
// `seedUserProjectConfig()` ignores it by design (otherwise `config edit` could not seed, and the
// bootstrap's own negative tests would pass vacuously). So any test that calls the primitive
// directly — or `configEdit`, which uses it — MUST stub `os.homedir()` to a temp dir itself.
process.env.INFRA_KIT_NO_SEED = '1'

// Second tripwire, same purpose, different mechanism.
//
// `initCore` DRIVES `claude plugin install` (src/lib/plugin-pointer/install-plugin), and three
// suites call it for real. Unguarded, every run of those suites would install this plugin into
// the developer's own Claude Code — recorded against a temp directory deleted seconds later — and
// each install would take tens of seconds against the network.
//
// A PATH SHIM, not an env kill switch. There is deliberately no product-facing way to turn the
// install off, so the guard must live entirely in the test environment: `src/__fixtures__/bin/claude`
// answers `--version`, exits 0 for the two plugin subcommands, and writes nothing. PREPENDED, so it
// wins over a real `claude` when the developer has one. Global, so a NEW test that calls `initCore`
// cannot reintroduce the side effect by omission.
//
// The shim writes no `installed_plugins.json` record on purpose: the installer verifies against that
// file, so `initCore` correctly reports `unverified` and warns. Forging the record would hollow out the
// one check that exists to catch a silent install failure.
process.env.PATH = `${path.join(import.meta.dirname, 'src', '__fixtures__', 'bin')}${path.delimiter}${process.env.PATH ?? ''}`
// The same directory shims `launchctl`, so no test can change a launchd service of this machine.

// Third tripwire: `setup`, `doctor` and the startup notice build the machine daemon's seams themselves when a
// test injects none, and those would read the developer's own key and contact their running daemon. Under
// vitest the defaults name no home and refuse; whatever a test passes still wins.
vi.mock('src/lib/machine/daemon-deps', async (importOriginal) => {
  const actual = await importOriginal<typeof import('src/lib/machine/daemon-deps')>()

  const refuse = async (): Promise<never> => {
    throw new Error('a test reached the real machine daemon: inject `machineDeps`')
  }

  return {
    ...actual,
    realDaemonDeps: (overrides: Parameters<typeof actual.realDaemonDeps>[0] = {}) => {
      return actual.realDaemonDeps({
        home: '/nowhere',
        hasGlobalBinary: () => {
          return false
        },
        run: refuse,
        readHealth: refuse,
        launchctl: {
          print: refuse,
          readDisabled: refuse,
          enable: refuse,
          bootstrap: refuse,
          kickstart: refuse,
          bootout: refuse,
        },
        ...overrides,
      })
    },
  }
})
