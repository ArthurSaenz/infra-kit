# @wl/vitest-config

Shared Vitest factories, and the shared StrykerJS (mutation testing) setup that runs on top of them.

## Vitest

Each package owns a `vitest.config.ts` that calls one factory with its own `import.meta.dirname`:

| Factory                    | Use for                                         |
| -------------------------- | ----------------------------------------------- |
| `defineNodeConfig`         | Node-environment tests: services, schemas, CLIs |
| `defineBrowserConfig`      | Browser-mode tests for non-React packages       |
| `defineReactBrowserConfig` | Browser-mode tests for React packages           |

## Mutation testing (Stryker)

Stryker changes the source in small ways ("mutants") and runs the tests. A mutant the tests do not catch
"survived": that behaviour is not really tested, whatever the coverage number says.

### Scope

A package is in scope when its Vitest config has **no browser project**. The Stryker Vitest runner does not
support Browser Mode, so every `defineBrowserConfig` / `defineReactBrowserConfig` package is out. A package with
both node and browser projects is out too.

### Wiring a package

`stryker.config.mjs` next to `vitest.config.ts`:

```js
import { defineStrykerConfig } from '@wl/vitest-config/stryker'

export default defineStrykerConfig(import.meta.dirname)
```

Scripts in its `package.json` (the package must list `@wl/vitest-config` as a devDependency, which links the
`wl-stryker` bin):

```json
"test-mutation": "wl-stryker run",
"test-mutation-check": "wl-stryker run --dryRunOnly"
```

The second argument overrides any Stryker option. Top-level keys replace the default; `vitest`, `htmlReporter`
and `thresholds` merge key by key; arrays (`mutate`, `reporters`, `plugins`) replace the default list. A package
whose source is not under `src/` needs its own `mutate`.

### Running

| Command                                    | What it does                                                    |
| ------------------------------------------ | --------------------------------------------------------------- |
| `pnpm --filter <pkg> test-mutation-check`  | Dry run: Stryker loads, instruments, and the tests pass once    |
| `pnpm --filter <pkg> test-mutation`        | Full run; report at `<pkg>/.stryker/report.html`                |
| `pnpm test-mutation` (repo root)           | Full run of every wired package, one at a time                  |

Runs are incremental (`.stryker/incremental.json`); `--force` re-tests every mutant. Neither command is part
of `qa`: a full run is many test runs. `thresholds.break` is `null`, so a low score never fails the command.

### Limits

- `--logLevel debug` crashes `@stryker-mutator/vitest-runner` 10.1.1 on Vitest 5 (it serialises a circular
  config). The default log level is enough to see the runner and the mutant count.
- A failed run leaves no sandbox (`cleanTempDir: 'always'`), so a stale copy never joins a normal test run.
  Pass `--cleanTempDir false` to keep it for debugging.
