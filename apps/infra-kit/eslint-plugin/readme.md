# @wl/eslint-plugin

Custom ESLint rules that enforce the white-label frontend architecture conventions.

## Installation

```bash
pnpm add -D @wl/eslint-plugin
```

## Usage (flat config)

Enable everything via the recommended preset. It is an array of config blocks
(rules scoped to `*.tsx`, with `component-file-order` and `props-type-name`
turned off for `*.stories.{ts,tsx}`), so spread it:

```js
// eslint.config.js
import wl from '@wl/eslint-plugin'

export default [...wl.configs.recommended]
```

Or register the plugin and pick rules manually:

```js
import wl from '@wl/eslint-plugin'

export default [
  {
    plugins: { '@wl': wl },
    rules: {
      '@wl/props-destructuring-newline': 'error',
    },
  },
]
```

## Rules

### `props-destructuring-newline`

🔧 Automatically fixable.

React components must accept a single `props` parameter and destructure it on
its own line inside the body, instead of destructuring inline in the parameter
list.

```tsx
// ❌ Incorrect
const UserCard = ({ user, className }: UserCardProps) => {
  return <div className={className}>{user.name}</div>
}

// ✅ Correct
const UserCard = (props: UserCardProps) => {
  const { user, className } = props

  return <div className={className}>{user.name}</div>
}
```

A function is treated as a component when its name is PascalCase (looking
through `memo`/`forwardRef`/`observer` wrappers) or when it returns JSX. Hooks,
plain helpers, and any function whose first parameter is not an object pattern
are ignored.

### `props-destructuring-blank-line`

🔧 Automatically fixable.

Require a blank line after the `const { ... } = props` destructuring statement
at the top of a component body.

```tsx
// ❌ Incorrect
const UserCard = (props: UserCardProps) => {
  const { user, className } = props
  return <div className={className}>{user.name}</div>
}

// ✅ Correct
const UserCard = (props: UserCardProps) => {
  const { user, className } = props

  return <div className={className}>{user.name}</div>
}
```

The rule only triggers inside components (same detection as above) and only for
a statement that destructures the `props` identifier. It is a no-op when the
destructuring is the last statement in the body.

### `props-type-reference`

A React component's props parameter must use a **named type** (e.g.
`ButtonProps`) rather than an inline object type literal. This keeps props types
discoverable, reusable, and consistent with the `ComponentNameProps` naming
convention. Report-only (it does not auto-extract the type).

```tsx
// ❌ Incorrect — inline object type on the props parameter
const Button = (props: { label: string }) => <button>{props.label}</button>
function Card({ title }: { title: string }) {
  return <div>{title}</div>
}

// ✅ Correct — a named type reference
const Button = (props: ButtonProps) => <button>{props.label}</button>
function Card({ title }: CardProps) {
  return <div>{title}</div>
}
```

A function is treated as a component with the same detection as the rules above
(PascalCase name through `memo`/`forwardRef`/`observer` wrappers, or a JSX
return). The message suggests `<ComponentName>Props` when the component name is
resolvable, and a generic phrasing for anonymous components.

Limitations (v1): only a bare inline object type (`{ ... }`) on the first
parameter is flagged. An intersection or union that merely _contains_ a literal
(e.g. `Base & { x: number }`) is left alone. A default parameter value
(`(props: { x } = {})`) is still flagged.

#### Option: `paths` / `ignore` (optional)

Same glob semantics as `component-file-order`: `paths` restricts the rule to
matching files, `ignore` skips matching files (and takes precedence over
`paths`).

```js
{
  rules: {
    '@wl/props-type-reference': ['error', { ignore: ['**/*.stories.tsx'] }],
  },
}
```

### `props-type-name`

A React component's props type must be named **`<ComponentName>Props`** (e.g.
`ButtonProps` for `Button`). This complements `props-type-reference`: that rule
requires a _named_ type (not an inline literal); this rule requires that name to
follow the convention. Report-only.

```tsx
// ❌ Incorrect — props type does not match the component name
const Button = (props: Props) => <button>{props.label}</button>
function Card({ title }: CardConfig) {
  return <div>{title}</div>
}

// ✅ Correct — `<ComponentName>Props`
const Button = (props: ButtonProps) => <button>{props.label}</button>
function Card({ title }: CardProps) {
  return <div>{title}</div>
}
```

The component is detected the same way as the other rules (PascalCase name
through `memo`/`forwardRef`/`observer` wrappers, or a JSX return). Only a simple
named type reference on the first parameter is checked: inline object types are
the `props-type-reference` rule's concern, and anonymous components, untyped
props, and qualified/generic annotations (`NS.Props`, `FC<Props>`) are left
alone. An imported props type with a non-conventional name is still flagged —
use `paths`/`ignore` to exempt it.

The recommended preset turns this rule **off for `*.stories.{ts,tsx}`**: story
templates legitimately reference the component's own props type (e.g.
`const Template = (args: ButtonProps) => ...`) rather than `<TemplateName>Props`.

#### Option: `paths` / `ignore` (optional)

Same glob semantics as `component-file-order`: `paths` restricts the rule to
matching files, `ignore` skips matching files (and takes precedence over
`paths`).

```js
{
  rules: {
    '@wl/props-type-name': ['error', { ignore: ['**/*.stories.tsx'] }],
  },
}
```

### `component-file-order`

Enforce a strict top-level order in files that contain a React component:
**imports → component props interface/type → component declaration**, with the
props interface declared **immediately before** the component — no constants,
helpers, or other declarations wedged between them. Helpers are allowed _after_
the component (or between two separate component blocks). Report-only (it does
not auto-reorder code).

```tsx
// ❌ Incorrect — interface before imports, or component before its interface
interface CardProps { title: string }
import { cn } from '#root/lib/utils'

// ✅ Correct
import { cn } from '#root/lib/utils'

interface CardProps {
  title: string
}

const Card = (props: CardProps) => {
  const { title } = props

  return <div className={cn('card')}>{title}</div>
}
```

The rule activates only when the file actually contains a component. A
component's props interface is matched by the **type its parameter actually
references** (e.g. `Props` in `(props: Props)`), not by a name convention — so an
interface named anything is enforced, as long as the component uses it. (When the
parameter has no resolvable named type, the rule falls back to looking for a
`<ComponentName>Props` interface.)

When the first component's props type is **imported** (e.g.
`import type { CardProps } from './types'`) instead of declared in the file,
there is no in-file interface to anchor against — so the component itself must
sit immediately after the imports, with no stray top-level definitions wedged in
between. Only the first component is anchored this way.

```tsx
// ❌ Incorrect — props imported, but a stray const sits before the component
import { cn } from '#root/lib/utils'
import type { CardProps } from './types'

const SOMETHING = 1

const Card = (props: CardProps) => <div className={cn('card')}>{props.title}</div>

// ✅ Correct — component immediately after the imports
import { cn } from '#root/lib/utils'
import type { CardProps } from './types'

const Card = (props: CardProps) => <div className={cn('card')}>{props.title}</div>
```

#### Option: `paths` (optional)

Restrict the rule to specific files via glob patterns. When omitted, it runs on
every file (you can also scope it the usual way with flat-config `files`).

```js
{
  rules: {
    '@wl/component-file-order': ['error', { paths: ['**/features/**', 'apps/*/ui/**'] }],
  },
}
```

Glob support: `*` matches within a path segment, `**` matches across segments,
`?` matches a single character. A file matches if any pattern matches its path.

### `component-arrow-function`

React components must be declared as **arrow functions**, not `function`
declarations or function expressions. This keeps component definitions consistent
across features and components. Report-only (it does not auto-convert the
function — hoisting, generics, and default-export semantics make a safe autofix
non-trivial).

```tsx
// ❌ Incorrect — function declaration
function Card(props: CardProps) {
  return <div>{props.title}</div>
}

// ❌ Incorrect — function expression
const Card = function (props: CardProps) {
  return <div>{props.title}</div>
}

// ✅ Correct — arrow function (memo/forwardRef wrappers are fine)
const Card = (props: CardProps) => <div>{props.title}</div>
const Memoized = memo((props: CardProps) => <div>{props.title}</div>)
```

A function is treated as a component with the same detection as the rules above
(PascalCase name through `memo`/`forwardRef`/`observer` wrappers, or a JSX
return) — so a PascalCase function is flagged even when it does not return JSX.
The message names the component when resolvable and uses a generic `component`
phrasing for anonymous defaults (e.g. `export default memo(function () { ... })`).
Only top-level declarations are inspected; re-exports (`export { Foo }`) and
`export default Foo` are governed at the declaration site.

The `recommended` preset enables this rule for `*.tsx` with a default
`ignore` of `['**/pages/**', '**/routes/**']`, since page and route modules
commonly use `function` declarations (and framework conventions such as
default-exported page/route functions).

#### Option: `paths` / `ignore` (optional)

Same glob semantics as `component-file-order`: `paths` restricts the rule to
matching files, `ignore` skips matching files (and takes precedence over
`paths`). Use `ignore` to exclude pages and routes (override the preset default
to add your own, e.g. an `app/` router):

```js
{
  rules: {
    '@wl/component-arrow-function': ['error', { ignore: ['**/pages/**', '**/routes/**', '**/app/**'] }],
  },
}
```

### `max-jsx-return-size`

Warn when a single component **return** renders too many JSX elements. Large
return blocks are hard to scan; the fix is to extract part of the markup into a
variable or a sub-component. Report-only — the remedy is left to the developer
(no autofix), because safely extracting JSX touches scope, hooks, and keys.

```tsx
// ❌ Incorrect — one return renders too many elements (default max 20)
const Dashboard = () => (
  <div>
    <header>…</header>
    <main>… lots of nested markup …</main>
    <footer>…</footer>
  </div>
)

// ✅ Correct — extract parts into variables or sub-components
const Dashboard = () => {
  const header = <header>…</header>
  const footer = <footer>…</footer>

  return (
    <div>
      {header}
      <Main />
      {footer}
    </div>
  )
}
```

The metric is a **count of `JSXElement` nodes in the returned expression** —
formatting-independent (Prettier reflow never changes the verdict). Each return
in a component is measured on its own, so a small guard such as
`if (loading) return <Spinner />` is never penalised by a large sibling return.

Counting rules:

- **Extraction lowers the count.** JSX hoisted into a variable is referenced as
  `{header}` (a JSX expression container, not a `JSXElement`), so it is not
  counted — extracting strictly reduces the number.
- **Fragments are free.** `<>…</>` contributes `0`; its children still count.
- **Inline-callback JSX counts** in the parent return: `<ul>{items.map(() => <li />)}</ul>`
  counts `<ul>` and `<li>` (extract a `<Row />` sub-component to reduce it).
- **Conditional branches are summed:** `cond ? <A /> : <B />` counts both sides.
- **JSX in attributes is counted:** `<Foo icon={<Icon />} />` counts `Foo` and `Icon`.

Only **top-level declared** components are inspected (same as
`component-arrow-function`), so anonymous inline callbacks are never reported on
their own. A top-level JSX-returning helper (e.g. `const renderRow = () => <li />`)
is treated as a component and measured. The message names the component when
resolvable and uses a generic `component` for anonymous defaults.

**Actionable message.** When one block dominates the return, the message points
at it — its tag, line, and element count — so a human (or an automated lint →
fix → lint loop) knows exactly what to lift out:

```
Dashboard renders 28 JSX elements in one return (max 20). Extract the largest
block — <section> at line 14 (12 elements) — into a variable or a sub-component.
```

When no single block dominates (e.g. many flat sibling elements), there is
nothing useful to point at, so the message instead advises splitting the return
into smaller sub-components.

#### Option: `maxElements` (optional)

The element ceiling before the rule reports. Defaults to `20`. Only counts
strictly greater than the ceiling are reported (`count === max` is allowed).

```js
{
  rules: {
    '@wl/max-jsx-return-size': ['error', { maxElements: 25 }],
  },
}
```

#### Option: `paths` / `ignore` (optional)

Same glob semantics as the other rules: `paths` restricts the rule to matching
files, `ignore` skips matching files (and takes precedence over `paths`).

### `max-components-per-file`

Caps how many React components a single file may declare; extra components
belong in their own files. This keeps files focused and discoverable instead of
growing into multi-component junk drawers.

```tsx
// ❌ Incorrect — 5 components in one file (default ceiling is 4)
const A = () => <div />
const B = () => <div />
const C = () => <div />
const D = () => <div />
const E = () => <div /> // reported here: "This file declares 5 components (max 4)"

// ✅ Correct — split the extra component into its own file
```

Only **top-level** declarations are counted. A multi-declarator statement
(`const A = () => …, B = () => …`) counts each component separately. Re-exports
(`export { X } from './x'`) declare nothing and are not counted, and
`styled.div\`…\``tagged templates are not component functions, so they are not
counted either. Nested / in-render components are intentionally out of scope —
that is a different concern (component identity / re-render stability), better
served by`react/no-unstable-nested-components`.

Detection uses the same heuristic as the other rules (PascalCase name through
`memo`/`forwardRef`/`observer` wrappers, or a JSX return). A consequence worth
knowing: a PascalCase-named function that returns a non-JSX value (e.g. a factory
`const Make = () => ({ … })`) is counted as a component, because the name
short-circuits the check. This is consistent across the plugin.

The rule reports **once per file**, anchored to the first component over the
limit, rather than once per excess component — there is no autofix, so a single
file-scoped diagnostic is more useful than N copies of the same advice.

In the recommended preset the ceiling is `4` for `*.tsx` generally and tightened
to `1` for dumb `*-component.tsx` files (matching the one-component-per-file
convention the props/order/stories rules already assume); `**/pages/**` and
`**/routes/**` are exempt, since route/page modules legitimately co-locate
multiple route or layout components. For a file that genuinely needs to break the
ceiling, use an inline `// eslint-disable-next-line @wl/max-components-per-file`.

#### Why a custom rule (vs `react/no-multi-comp`)

`eslint-plugin-react`'s `no-multi-comp` covers similar ground but effectively
enforces a fixed ceiling of 1 (it flags the 2nd+ component) and cannot be
configured to an arbitrary limit. This rule exists because it (1) supports a
configurable `maxComponents` ceiling, (2) supports tiered per-file-type limits
via flat-config layering, and (3) reuses this plugin's centralized component
detection so its behavior matches the sibling `@wl` rules. (`eslint-plugin-react`
is not a dependency of this repo.)

#### Option: `maxComponents` (optional)

The component ceiling before the rule reports. Defaults to `4`. Only counts
strictly greater than the ceiling are reported (`count === max` is allowed).

```js
{
  rules: {
    '@wl/max-components-per-file': ['error', { maxComponents: 2 }],
  },
}
```

#### Option: `paths` / `ignore` (optional)

Same glob semantics as the other rules: `paths` restricts the rule to matching
files, `ignore` skips matching files (and takes precedence over `paths`).

> **Flat-config note:** options are **replaced**, not merged, across matching
> config blocks. If you override `maxComponents` for a glob, re-declare `ignore`
> in that same block or its exemptions are lost.

### `require-component-stories`

Require a co-located Storybook story for every dumb component. By default it enforces two layouts,
mirroring the white-label `fe-architect` convention:

| Layout                   | Component file                                       | Required story                                                               |
| ------------------------ | ---------------------------------------------------- | ---------------------------------------------------------------------------- |
| Feature component        | `features/<feature>/components/<name>-component.tsx` | `features/<feature>/__stories__/<name>-component.stories.tsx` (feature root) |
| Shared default component | `components/default/<name>-component.tsx`            | `components/default/__stories__/<name>-component.stories.tsx` (sibling)      |

A file is treated as a dumb component when it ends with the `-component` suffix, has a `.tsx`/`.jsx`
extension, sits directly inside a `components/` directory (feature layout) or `components/default/`
(shared layout), and — by default — actually declares a React component. Containers, nested
`components/sub/*` files, barrels (`index.*`), and type files are never required to have stories. The
story is satisfied when any candidate (`.tsx`, `.jsx`, `.ts`, `.js`) exists on disk.

```js
{
  rules: {
    '@wl/require-component-stories': 'error',
  },
}
```

#### Options (all optional)

| Option                | Default                          | Description                                                                                              |
| --------------------- | -------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `paths`               | `[]`                             | Restrict the rule to files matching these globs.                                                         |
| `ignore`              | `[]`                             | Skip files matching these globs (takes precedence over `paths`).                                         |
| `storiesDir`          | `'__stories__'`                  | Directory name a story must live in.                                                                     |
| `storySuffix`         | `'.stories'`                     | Suffix inserted before the extension.                                                                    |
| `storyExtensions`     | `['.tsx', '.jsx', '.ts', '.js']` | Accepted story extensions, in priority order.                                                            |
| `componentSuffix`     | `'-component'`                   | Basename suffix a component must end with (`''` disables the check).                                     |
| `requireComponentAst` | `true`                           | When true, only require a story for files that actually declare a component.                             |
| `extraTargets`        | `[]`                             | Extra structured layouts: `{ componentsDir, anchorParentDir?, storyMode: 'feature-root' \| 'sibling' }`. |

```js
{
  rules: {
    '@wl/require-component-stories': ['error', {
      extraTargets: [{ componentsDir: 'widgets', anchorParentDir: 'ui', storyMode: 'sibling' }],
    }],
  },
}
```

#### Caveats

- **Filesystem-coupled.** Unlike pure AST rules, this one checks the disk for a sibling story file,
  so results depend on the working-tree state.
- **`--cache`.** Adding or removing a story file does not change the component file, so a cached
  ESLint result can go stale. Run without `--cache` in CI (or invalidate the cache) if you rely on
  this rule as a gate.
- **Case sensitivity.** The existence check is exact-case; a casing mismatch may pass on a
  case-insensitive filesystem (macOS) and fail on a case-sensitive one (Linux CI).
- **Unanchored globs.** `paths`/`ignore` patterns match anywhere in the path, so anchor them
  (e.g. start with `**/`) when you need precision.

### `story-title-prefix`

💡 Has suggestions.

Require a Storybook `title` to **start with where the story sits in `src/`**, so the sidebar groups
stories the way the code does. The first segment(s) are fixed:

| Story file                         | Package type | Title must start with |
| ---------------------------------- | ------------ | --------------------- |
| `src/features/<name>/**`           | any          | `features/<name>/`    |
| `src/components/**`                | frontend     | `components/`         |
| `src/<layer>/**` (`lib`, `pages`…) | frontend     | `<layer>/`            |
| `src/**` outside `features/`       | lib          | `components/`         |
| `src/*` or `src/__stories__/**`    | any          | `components/`         |

```tsx
// src/features/layouts/__stories__/footer.stories.tsx

// ❌ Incorrect
const meta = { title: 'components/templates/footer' } satisfies Meta

// ✅ Correct
const meta = { title: 'features/layouts/footer' } satisfies Meta
```

The prefix is case-sensitive and the feature name must equal its folder. The title is read from
`export default { … }` or from the top-level `const` it exports. A meta without a `title` is
reported (Storybook's auto-title would expose `__stories__` in the sidebar). A computed title is
skipped. The suggestion replaces the wrong prefix (`features/<x>/` counts as two segments, anything
else as one). It is a suggestion and not an autofix, because the rest of the title may need a manual
rename. Backend, e2e and mobile packages are skipped, using the same package-type resolution as
`package-structure`.

#### Options

| Option   | Type       | Default | Description                                    |
| -------- | ---------- | ------- | ---------------------------------------------- |
| `ignore` | `string[]` | `[]`    | Globs; the rule is skipped for matching files. |

The recommended preset enables it on `*.stories.{ts,tsx,js,jsx}`.

### `package-structure`

Allowlist the **layers under a package's `src/`**, and the **segments inside them**, per package
type. A file that sits in a directory the lists do not name is reported once, at the top of the
file — every file under the offending directory carries the same message, which is how a "red
folder" surfaces in the IDE explorer. The message names the skill that owns that layout, so the fix
has an owner:

```
`core` is not an allowed `src/` layer for package type `frontend` (allowed: app, features, lib, components, pages, routes, __tests__). See /infra-kit:fe-architect for the frontend layout.
`hooks` is not an allowed segment of `features/user` for package type `frontend` (allowed: containers, components, services, __stories__, __tests__). See /infra-kit:fe-architect for the frontend layout.
```

Two levels are checked:

- **Layers** — the first directory under `src/` must be in `layers`.
- **Segments** — inside a layer that has a `segments` key, the next directory must be in that list.
  `features/*` means "inside every folder of `features/`" (each folder is a unit of any name, e.g. a
  feature or a service); `services` (no `/*`) would mean "directly inside `services/`". A layer
  without a key is not inspected below its first level.

On top of the allowlist, an entry's **`required`** layers must exist as directories under `src/`. A
`backend` package requires `controllers_lambda/` and `controllers_server/` by default; while one is
missing, every file under `src/` (files directly in `src/` and `__tests__/` included) reports it, one
message per missing folder, after any layer or segment message:

```
`src/controllers_server/` is missing: every `backend` package must have `src/controllers_lambda/` and `src/controllers_server/`. Create the folder (a `.gitkeep` keeps it in git while empty); if this persists after creating it, re-run ESLint without `--cache`. See /infra-kit:be-architect for the backend layout.
```

A folder holding only a `.gitkeep` satisfies the check; a _file_ with the folder's name does not.

Never reported by the allowlist: files — in `src/` itself, in a layer, in a unit
(`features/user/index.ts`) — and anything deeper than a segment (`features/user/components/default/…`).
A file not under `<package>/src/` at all is silent, so a shipped `dist/src/**` is too. A `__tests__`
or `__stories__` folder is an ordinary name: allowed exactly where a list says so.

```js
{
  rules: {
    '@wl/package-structure': 'error',
  },
}
```

#### How the package type is resolved

The package root is the nearest ancestor of the linted file holding an `infra-kit.config.ts` or a
`package.json`. Its type is the `type` **literal** declared in `infra-kit.config.ts` when there is one
(`type: 'backend'`); otherwise the same inference the `infra-kit` CLI uses — `apps/<app>/ui` →
`frontend`, `apps/<app>/api` → `backend`, `apps/<app>/tests` → `e2e`, a `mobile-app` directory →
`mobile`, then dependency signals (`@playwright/test` → `e2e`, `@capacitor/*` → `mobile`,
`serverless` → `backend`), falling back to `lib`.

The config file is read as **text** — it is never imported or executed — and re-read when its mtime
changes, so an edit is picked up by the next lint of any file in that package, in CI and in the IDE
language server alike. A computed `type` (`type: pickType()`) is not a literal and falls back to
inference.

#### Options

One entry per package type. An **absent** key uses the built-in default below; a **present** key
replaces the whole entry (`layers`, `segments`, `required` and `skill`) — there is no merging, so a
`backend` override that omits `required` checks no folder's existence. A type with no entry is
silent, which is why `mobile` and `lib` report nothing by default: their layouts are not settled.

| Type       | Default `layers`                                                                        | Default `segments`                                                                | Default `skill`            |
| ---------- | --------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- | -------------------------- |
| `frontend` | `app`, `features`, `lib`, `components`, `pages`, `routes`, `__tests__`                  | `features/*` → `containers`, `components`, `services`, `__stories__`, `__tests__` | `/infra-kit:fe-architect`  |
| `backend`  | `controllers_lambda`, `controllers_server`, `services`, `lib`, `config`, `__tests__`    | `services/*` → `__tests__`, `lib`                                                 | `/infra-kit:be-architect`  |
| `e2e`      | `tests`, `visual`, `setup`, `pages`, `config`, `lib`, `components`, `mocks`, `fixtures` | `tests/*`, `visual/*` → `pages`, `fixtures`, `mocks`, `data`, `lib`               | `/infra-kit:e2e-architect` |
| `mobile`   | — (silent)                                                                              | —                                                                                 | —                          |
| `lib`      | — (silent)                                                                              | —                                                                                 | —                          |

Default `required`: only `backend` requires layers, and which ones follows the runtime files the
package ships: `serverless.yml` (Event Functions) → `controllers_lambda`;
`src/controllers_server/server.ts` (a Web Function) → `controllers_server`; both → both. A backend
with neither file gets the `missingRuntime` message, which names the two fixes. `controllers_server`
stays an allowed layer for an event-only package. A consumer `backend` option replaces this rule and
owns its `required` list. No other type requires a layer.

| Option            | Type                       | Description                                                                                                                                     |
| ----------------- | -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `<type>.layers`   | `string[]`                 | Allowed first-level `src/` directories for that type.                                                                                           |
| `<type>.segments` | `Record<string, string[]>` | Allowed directories one level down, keyed by `<layer>/*` (inside each folder of the layer) or `<layer>`. A key must name a layer from `layers`. |
| `<type>.required` | `string[]`                 | Layers that must exist as directories under `src/`. Each must be in `layers` and be a single folder name (no `/`).                              |
| `<type>.skill`    | `string`                   | Appended as "See `<skill>` for the `<type>` layout."; `''` or absent drops the sentence.                                                        |
| `ignore`          | `string[]`                 | Skip files matching these globs.                                                                                                                |

```js
// Override one type wholesale; the other types keep their defaults.
export default config({
  rules: {
    '@wl/package-structure': [
      'error',
      {
        backend: {
          layers: ['handlers', 'services', 'libs', 'local'],
          segments: { 'services/*': ['__tests__', 'fixtures'] },
          // Restated: the override replaces the default `required` too.
          required: ['handlers'],
          skill: '/infra-kit:be-architect',
        },
      },
    ],
  },
})
```

Flat config **replaces** rule options across matching blocks (it does not merge), so a consumer
override restates every type it wants to change — and only those.

#### Caveats

- **Filesystem-coupled.** The rule stats the package's `infra-kit.config.ts` once per linted file
  (microseconds) and reads it only when the mtime changed, plus one uncached stat per `required`
  layer, so an IDE sees a created folder without a restart. `package.json` dependency signals are
  read once per lint process; adding `@playwright/test` mid-session is a `pnpm install` event, not an
  edit-lint loop, and is seen by the next process.
- **`--cache`.** Renaming a directory changes every file path under it, so ESLint's cache already
  misses; editing `infra-kit.config.ts` or creating / deleting a `required` folder does not touch the
  linted files, so a cached result can go stale in either direction until those files change — a
  `missingRequired` that persists after the folder exists is a cache replay. Run without `--cache` in
  CI if you rely on this rule as a gate.
- **Case-insensitive disks.** On macOS's default filesystem `src/Controllers_Server/` satisfies the
  `controllers_server` check locally, while Linux CI reports it missing; `wl-config/folder-case` flags the
  mis-cased name either way.

### `test-location`

Require unit tests to be **`*.test.*` files in a `__tests__/` folder beside the code they test**,
never next to the source file. The file is reported at the top, with the path to move it to:

```
`slugs.test.ts` sits next to its source. Move it to `src/lib/__tests__/slugs.test.ts` — tests live in a `__tests__/` folder beside the code they test.
```

Inside a frontend feature (`src/…/features/<name>/`) the only place is the feature root's
`__tests__/` — the `/infra-kit:fe-architect` layout — so `features/<name>/services/__tests__/` is
reported too, with `features/<name>/__tests__/` as the target. Elsewhere any `__tests__` segment in
the path satisfies the rule, so nested folders (`__tests__/fixtures/…`) are fine.

`.spec` is reserved for Playwright: a `*.spec.*` file is reported with its `*.test.*` name. Files in
an `e2e` package (by the same package-type resolution `package-structure` uses) are never reported
— `e2e-file-layout` owns their layout.

```js
{
  rules: {
    '@wl/test-location': ['error', { ignore: ['**/*.e2e.test.*'] }],
  },
}
```

#### Options

| Option   | Type       | Default | Description                                    |
| -------- | ---------- | ------- | ---------------------------------------------- |
| `ignore` | `string[]` | `[]`    | Globs; the rule is skipped for matching files. |

The recommended preset enables it on test-file names only, with `ignore: ['**/*.e2e.test.*']` for
e2e suites that sit in a package of another type.

### `layer-imports`

Allow imports only to the **same or a lower layer** of a package's `src/`. The default levels,
lowest first (folders on one level may import each other):

```
lib, components, shared, assets, styles, data → core, entities → features → pages, routes → app, renderer, mobile
```

A file in `src/features/` may import `lib/`, `components/`, `entities/` and other features, but not
`pages/` or `app/`. The import is reported on its path, with the order spelled out:

```
`features` cannot import `#root/app/navigation` from the higher layer `app`. Layers import only their own level or below: lib, components, shared, assets, styles, data → core, entities → features → pages, routes → app, renderer, mobile. Move the shared code down into a lower layer, or pass it in from above.
```

The target is resolved from `#root/…` (the alias for `src/`) and from relative paths; package
imports and other aliases are never reported. Static imports, re-exports and `import('…')` are
checked. Type-only imports (`import type`, `typeof import()`) carry no runtime edge and are allowed
unless `allowTypeImports: false`. Files directly in `src/`, in an unlisted folder, in an `e2e`
package, and test files (`__tests__/`, `*.test.*`, `*.spec.*`) are skipped: a test sets up its own
environment (global styles, providers) like an entry point and is not part of the runtime graph.

A **backend** package (type resolved as `package-structure` resolves it) gets its own default levels:

```
lib, config, services → controllers_lambda, controllers_server
```

Nothing imports a controller at runtime: controllers compose services, never the reverse. The two
controller layers share the top level, so they may import each other. `controllers/` is not a level:
an import into it is not judged, and `package-structure` reports the folder itself. `lib` and
`services` share a level because [`service-public-api`](#service-public-api) owns that edge
(`libRuntimeImport`, with its `libRuntimeAllow` escape). An explicit `layers` replaces these levels too.

Imports between features are left to `eslint-plugin-boundaries`; this rule only judges direction.
`isolate` adds one sibling rule for folders whose children are independent units — with
`isolate: ['commands']`, `src/commands/setup/**` may not import `src/commands/doctor/**`:

```
`commands/setup` cannot import `src/commands/doctor/doctor` from its sibling `commands/doctor`: folders under `commands/` are isolated from each other. Move the shared code down into a lower layer, or pass it in from above.
```

```js
{
  rules: {
    '@wl/layer-imports': ['error', { layers: [['lib', 'components'], ['features'], ['pages'], ['app']] }],
  },
}
```

#### Options

| Option             | Type         | Default          | Description                                                          |
| ------------------ | ------------ | ---------------- | -------------------------------------------------------------------- |
| `layers`           | `string[][]` | the levels above | Folders under `src/`, lowest level first; one inner array per level. |
| `allowTypeImports` | `boolean`    | `true`           | Whether type-only imports may point at a higher layer.               |
| `rootAlias`        | `string`     | `'#root'`        | The alias that maps to `src/`.                                       |
| `ignore`           | `string[]`   | `[]`             | Globs; the rule is skipped for matching files.                       |
| `isolate`          | `string[]`   | `[]`             | Folders whose subfolders may not import each other.                  |

### `feature-public-api`

Require code outside a feature to import it **only through its public API** — `features/<name>` or
`features/<name>/index` — whatever form the path takes. It closes the gaps of a
`no-restricted-imports` pattern on `**/features/*/**`: relative deep paths
(`../../other/components/x`) and type-level `typeof import('#root/features/x/services')` are
reported too, and so are assets and stories inside another feature.

```
`../../flights-result/components/picker-component` reaches into the internals of feature `flights-result`. Import from its public API `#root/features/flights-result` instead, exporting what you need from `features/flights-result/index.ts`.
```

Imports inside the same feature are never reported. Type-only imports are reported as well: a type
is part of the public API or it is internal.

#### Options

| Option      | Type       | Default   | Description                                    |
| ----------- | ---------- | --------- | ---------------------------------------------- |
| `rootAlias` | `string`   | `'#root'` | The alias that maps to `src/`.                 |
| `ignore`    | `string[]` | `[]`      | Globs; the rule is skipped for matching files. |

### `no-feature-self-import`

Forbid a feature from importing **itself through its own public API** (`#root/features/<own>`,
`'..'`, `'../index'`). The feature's `index.ts` re-exports the importing file, so the import closes
a cycle and can hand back `undefined` during module evaluation.

```
`#root/features/coupons` imports feature `coupons` through its own public API from inside it, which makes an import cycle via `index.ts`. Import the module that defines it with a relative path instead.
```

A type-only self-import closes no runtime cycle, so it gets its own message that asks for the
relative path by convention instead:

```
`#root/features/coupons` reads types of feature `coupons` through its own public API from inside it. Import them from the module that defines them with a relative path; the public API is for code outside the feature.
```

Files in the feature's `__tests__/` and `__stories__/` are exempt: they consume the feature from
outside, so the public API is the right entry for them.

#### Options

| Option      | Type       | Default   | Description                                    |
| ----------- | ---------- | --------- | ---------------------------------------------- |
| `rootAlias` | `string`   | `'#root'` | The alias that maps to `src/`.                 |
| `ignore`    | `string[]` | `[]`      | Globs; the rule is skipped for matching files. |

### `no-import-cycle`

Forbid **runtime import cycles** inside a package's `src/`. A cycle can hand back `undefined` during
module evaluation, and it means that neither side can be read, tested or moved without the other.

A cycle between files is always reported, with the whole chain:

```
`../b` closes an import cycle: lib/a/a.ts → lib/b/b.ts → lib/a/a.ts. Move the shared code into a file both sides import, or pass it in as an argument.
```

`modules` adds cycles between **folders**, which can exist with no file cycle: `lib/a/one.ts` imports
`lib/b`, and `lib/b` imports `lib/a/two.ts`. It lists the folders under `src/` whose subfolders are
modules; every other top-level folder is one module.

```
`src/integrations/gh` closes an import cycle between modules: lib/release → integrations/gh → lib/release. Move the shared code into a module both sides import, or pass it in as an argument.
```

Static imports, re-exports and `import('…')` make an edge. Type-only imports do not, and test files are
neither checked nor part of the graph. `require()`, `import x = require()` and a template-literal
`import()` are not seen. The other files are read from disk with the parser of the linted file. The
recommended preset does not enable this rule.

`eslint --cache` never hides a new cycle: its new import is in a changed, so re-linted, file. It can keep
reporting a **fixed** one, because every file of the cycle was reported and only one of them changed.
Delete the cache file when that happens.

```js
{
  rules: {
    '@wl/no-import-cycle': ['error', { modules: ['lib', 'features'] }],
  },
}
```

#### Options

| Option      | Type       | Default   | Description                                                       |
| ----------- | ---------- | --------- | ----------------------------------------------------------------- |
| `modules`   | `string[]` | `[]`      | Folders under `src/` whose subfolders are modules without cycles. |
| `rootAlias` | `string`   | `'#root'` | The alias that maps to `src/`.                                    |
| `ignore`    | `string[]` | `[]`      | Globs; the rule is skipped for matching files.                    |

### `atom-naming`

Jotai atoms declared at module top level follow the fe-architect naming rules:

- a readable atom (primitive, derived, read-write, `atomFamily`) starts with **`$`**;
- a write-only atom (`atom(null, write)`) has no `$` and ends with **`Fx`** when `write` is `async`, **`Atom`** otherwise;
- the write function takes at most one argument after `get, set`, typed as a named **`*Args`** type.

```ts
// ❌ Incorrect
export const isOpen = atom(false)
export const toggleOpenedCard = atom(null, (get, set, currentId: string) => {})
export const startSearch = atom(null, async (_get, set, args: Omit<SearchArg, 'navigate'>) => {})

// ✅ Correct
export const $isOpen = atom(false)
export const toggleOpenedCardAtom = atom(null, (get, set, args: ToggleOpenedCardArgs) => {})
export const startSearchFx = atom(null, async (_get, set, args: StartSearchArgs) => {})
```

No autofix: renaming an exported atom touches every importer. A write function passed by reference
(`atom(null, fn)`) accepts either suffix, and an untyped argument passes (tsc already types it).

#### Options

| Option           | Type       | Default  |
| ---------------- | ---------- | -------- |
| `readablePrefix` | `string`   | `'$'`    |
| `asyncSuffix`    | `string`   | `'Fx'`   |
| `syncSuffix`     | `string`   | `'Atom'` |
| `argsSuffix`     | `string`   | `'Args'` |
| `paths`/`ignore` | `string[]` | `[]`     |

### `no-hooks-in-services`

A service is atoms and pure functions. A `use*` function declared in `services/**`, `services.ts`,
`service.ts` or `entities/**/model.ts` is reported; the hook belongs in a container or `lib/`.
Backend and e2e packages are skipped (backends have `src/services/` too).

```ts
// ❌ services/main.ts
export const useCatalogComments = (module: ECategory) => { … }

// ✅ services/main.ts
export const loadCatalogDataFx = atom(null, async (_get, set, args: LoadCatalogDataArgs) => { … })
```

`paths` replaces the default locations; `ignore` skips files.

### `feature-files`

`package-structure` judges a feature's folders; this rule judges its files.

- Feature root: `index`, `types`, `services`, `analytics`, `constants`, `translates` (`.ts`/`.tsx`), plus `extraRootFiles`.
- `services/` direct children: `main`, `api`, `libs`, `index`, `types`, `constants`, plus `extraServiceFiles`.
- A feature has `services.ts` **or** `services/`, not both.
- A service file renders nothing: JSX in it is reported.

Tests, stories and `.d.ts` files are skipped, as are backend and e2e packages.

```
"service.ts" is not an allowed feature-root file. Allowed: index.ts, types.ts, services.ts, analytics.ts, constants.ts, translates.ts.
```

#### Options

| Option              | Type       | Default | Description                          |
| ------------------- | ---------- | ------- | ------------------------------------ |
| `extraRootFiles`    | `string[]` | `[]`    | Extra root names, without extension. |
| `extraServiceFiles` | `string[]` | `[]`    | Extra `services/` names, likewise.   |
| `paths`/`ignore`    | `string[]` | `[]`    | Globs restricting / skipping files.  |

### `services-namespace-import`

🔧 Automatically fixable.

A relative import of a `services` module (`./services`, `../services`, `../services/index`) is a
namespace import named `service`, so every call site reads as `service.<member>` and a `vi.mock` of the
module replaces what the code actually reads. `import type` and inline `type` specifiers are allowed.

```ts
// ❌ Incorrect
import { $isOpen, fetchItemsFx } from '../services'
import * as services from '../services'
// ✅ Correct
import * as service from '../services'
import type { Item } from '../services'
```

```
Import `../services` as a namespace — `import * as service from '../services'` — and read members as `service.<member>`.
Name the `../services` namespace `service`, not `services`.
```

Autofix rewrites the import and prefixes every reference (`{ foo }` becomes `{ foo: service.foo }`). It
stands down — the report stays — when a reference is a JSX tag or a local re-export, when `service` is
already bound or shadowed where a reference sits, or when a file imports two different services modules.
Tests and stories are checked too; `index.*` barrels (which publish the services under a module-specific
name) and backend and e2e packages are skipped.

#### Options

| Option           | Type       | Default     | Description                         |
| ---------------- | ---------- | ----------- | ----------------------------------- |
| `name`           | `string`   | `'service'` | The namespace binding.              |
| `paths`/`ignore` | `string[]` | `[]`        | Globs restricting / skipping files. |

### `component-name-matches-file`

The exported component is named after its file in PascalCase: `abroad-slider-component.tsx` →
`AbroadSliderComponent`, `julyo-baggage-container.tsx` → `JulyoBaggageContainer`. A file under
`components/` ends with `-component.tsx`, one under `containers/` with `-container.tsx`.

```tsx
// ❌ components/abroad-slider-component.tsx
export const AbroadSlider = (props: AbroadSliderProps) => …

// ✅
export const AbroadSliderComponent = (props: AbroadSliderComponentProps) => …
```

A suggestion renames the component inside the file; importers are left to you. With several exported
components one matching name is enough. `index.tsx`, stories and tests are skipped.

It runs on `**/features/**`, `**/*-component.tsx` and `**/*-container.tsx` by default (`paths` replaces that).
`ignore` defaults to `**/pages/**`, `**/routes/**`, `**/renderer/**`, `**/primitives/**`; a value you
pass **replaces** that default.

### `component-classname`

A dumb component (`features/*/components/**`, `*-component.tsx`) accepts `className` and merges it
into its root element.

```tsx
// ❌
export interface BadgeComponentProps { label: string }
export const BadgeComponent = (props: BadgeComponentProps) => <span className="rounded">{props.label}</span>

// ✅
export interface BadgeComponentProps { label: string; className?: string }
export const BadgeComponent = (props: BadgeComponentProps) => {
  const { label, className } = props

  return <span className={cn('rounded', className)}>{label}</span>
}
```

The fix adds `className?: string` to an in-file props type. The root is checked only for a single
non-Fragment JSX return; a spread attribute passes. `cn(styles.root, className)` passes, so CSS
modules need no option. Imported or generic props types are skipped. Options: `paths`, `ignore`.

### `dumb-component-purity`

A dumb component renders props. In its scope (same as `component-classname`) only these hooks are
allowed: `useState`, `useRef`, `useMemo`, `useCallback`, `useId`, `useEffect`, `useLayoutEffect`,
`useImperativeHandle`, plus `allowHooks`. Any other hook — including a `#root/lib` wrapper around
state — is reported, and so is `fetch`, `httpClient.*` or an analytics call inside an effect.

```
"useFeatureFlag" is not in the allowed hook list for dumb components. Call it in the container and pass the value as a prop.
```

| Option           | Type       | Default | Description                                   |
| ---------------- | ---------- | ------- | --------------------------------------------- |
| `allowHooks`     | `string[]` | `[]`    | Added to the defaults (e.g. `useMediaQuery`). |
| `paths`/`ignore` | `string[]` | scope   | `paths` replaces the default scope.           |

### `service-files`

`package-structure` judges a backend's folders; this rule judges the files in `src/services/`. Every
service lives in a **domain folder** `services/<domain>/`, which holds only:

| Entry                      | Notes                                                                    |
| -------------------------- | ------------------------------------------------------------------------ |
| `index.ts`                 | Mandatory: the domain's public API and the only entry from outside.      |
| `<kebab-name>.service.ts`  | Stem in kebab-case: `order-type.service.ts`, not `orderType.service.ts`. |
| `types.ts`, `constants.ts` | Plain names; `chats.types.ts` is reported.                               |
| `lib/**`                   | Private helpers, any name.                                               |
| `__tests__/**`             | Exempt from the name check (`test-location` owns test files).            |

Any extension in `.[cm]?[jt]s` counts. Four message ids:

- `flatFile` — a file directly in `services/`, including `services/index.ts`.
- `testsOutsideDomain` — `services/__tests__/` is not a domain; tests that span domains go in `src/__tests__/`.
- `unknownFile` — a domain-root file outside the allowlist.
- `missingIndex` — any file under `services/<domain>/` (also in `lib/` and `__tests__/`) while the domain has no `index.*`.

```
`client.ts` is not an allowed file in domain `orders`. Allowed: index.ts, <kebab-name>.service.ts, types.ts, constants.ts; helpers go in `lib/`, tests in `__tests__/`. See /infra-kit:be-architect for the backend service layout.
```

Only **backend** packages are judged, with the type resolved as `package-structure` resolves it;
frontend, lib, e2e and mobile packages are silent, and so are `.d.ts` files. `missingIndex` checks the
disk, so an IDE server can show a stale result until the file is linted again after `index.ts` is
added. The recommended preset enables it.

#### Options

| Option   | Type       | Default | Description                                    |
| -------- | ---------- | ------- | ---------------------------------------------- |
| `ignore` | `string[]` | `[]`    | Globs; the rule is skipped for matching files. |

### `service-public-api`

Hold a **backend** package's imports to its service domains (see [`service-files`](#service-files)):

- `deepImport` — a path into `services/<domain>/` other than `services/<domain>` or
  `services/<domain>/index.*`, from outside that domain. Type and value imports alike, alias
  (`#root/services/…`) or relative.
- `crossDomainRuntime` — a runtime import from a file anywhere in `services/<a>/**` into
  `services/<b>`. Files in the domain's `__tests__/` are **not** exempt: a test that wires several
  domains is an integration test and lives in `src/__tests__/`.
- `libRuntimeImport` — a runtime import from `src/lib/**` into `services/**`. `src/lib/` must stay
  domain-free; composition roots can be allowed with `libRuntimeAllow`.
- `selfImport` — a runtime import of the domain's own `index.*` from inside it
  (`#root/services/<own>`, `'..'`, `'./index.js'`). The index re-exports the importing file, so the
  import closes a cycle and can hand back `undefined` during module evaluation. Type-only imports and
  files in the domain's `__tests__/` are not reported.

A value deep import from a sibling domain is reported under both `deepImport` and
`crossDomainRuntime`. Controllers may import domains at runtime through `index.ts`: composing
services is their job.

```
`../orders/index.js` imports domain `orders` at runtime from domain `payments`. Domains share only types (`import type`); compose services in a controller instead. See /infra-kit:be-architect for the backend import rules.
```

Checked: import and re-export declarations, dynamic `import()`, `typeof import()` and
`import x = require()`. Which forms count as type-only:

| Form                                     | Counts as |
| ---------------------------------------- | --------- |
| `import type { A } from '…'`             | type      |
| `export type { A } from '…'`             | type      |
| `import { type A, type B } from '…'`     | type      |
| `typeof import('…')`                     | type      |
| `import { type A, B } from '…'` (mixed)  | runtime   |
| `import '…'` (side effect)               | runtime   |
| `import('…')`                            | runtime   |
| `export * from '…'`, `export { a } from` | runtime   |
| `import x = require('…')`                | runtime   |

The rule judges **syntax**, not what the compiler emits. With `verbatimModuleSyntax` off (as in the
shared service tsconfig), tsc elides an unmarked import that is only used as a type, so lint is
stricter than runtime: mark type imports `import type`.

#### Overlap with config layers

The shared ESLint config already covers part of this, and both reports stay on as defence in depth.
One fix clears both; a suppression of either is equally banned.

| Violation                                                                        | Reported by                                                                       |
| -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `#root/services/x/y.service.js` / `../services/x/y.service.js` from a controller | `deepImport` **and** `no-restricted-imports` (`**/services/*/**`)                 |
| `../orders/order.service.js` from a sibling domain                               | `deepImport` (+ `crossDomainRuntime` if value); `no-restricted-imports` misses it |
| Value import between two domain folders                                          | `crossDomainRuntime` **and** `boundaries/dependencies`                            |

`no-restricted-imports` matches specifier text, so relative deep paths from a sibling domain pass it;
`boundaries` drops out with `boundaries: false` and does not see flat files. This rule covers both.

The recommended preset enables it with no options. An app whose `src/lib/` holds a composition root
restates the rule in a later, scoped block:

```js
{
  files: ['src/**/*.{ts,mts,cts,js}'],
  rules: {
    '@wl/service-public-api': ['error', { libRuntimeAllow: ['**/src/lib/container/**'] }],
  },
}
```

#### Options

| Option            | Type       | Default   | Description                                                        |
| ----------------- | ---------- | --------- | ------------------------------------------------------------------ |
| `rootAlias`       | `string`   | `'#root'` | The alias that maps to `src/`.                                     |
| `libRuntimeAllow` | `string[]` | `[]`      | Globs of `src/lib/**` files allowed to import services at runtime. |
| `ignore`          | `string[]` | `[]`      | Globs; the rule is skipped for matching files.                     |

### `no-inline-constructor-args`

A composition root builds a project class with `new X(dep1, dep2, …)`. Every argument must name its
dependency. An inline call or an inline `new` hides a dependency inside the argument list.

❌ Bad:

```ts
const service = new ServiceOrder(logger, repoOrders, new ServiceEvents(BOOKING_SOURCE.hulyo).forOrders())
```

✅ Good:

```ts
const orderEvents = new ServiceEvents(BOOKING_SOURCE.hulyo).forOrders()

const service = new ServiceOrder(logger, repoOrders, orderEvents)
```

An argument is **refused** when a call node (`f()`, `a?.b()`, `new Y()`, a tagged template,
`import()`) is reachable from it without entering a function. Wrappers do not hide a call: `as`,
`satisfies`, `!`, `<T>`, `await`, parentheses, spreads, conditionals, logical and binary operators,
template literals, member access (`getCtx().metrics`) and computed keys are all looked into. Function
and arrow expressions are not entered: their bodies run later. Identifiers, member access
(`ctx.obs.metrics`, `this.repo`), literals, `undefined` and any call-free expression
(`process.env['X'] || ''`) pass.

Four message ids:

- `inlineCall` — the first call in the argument is a call.
- `inlineNew` — the first call in the argument is a `new`; the message names the inner class.
- `inlineProperty` — an object-literal argument; reported on the first property that holds a call
  (spread properties too). One report per argument.
- `inlineElement` — an array-literal argument; reported on the first element that holds a call.

```
Argument 3 of `new ServiceOrder(…)` is an inline call. Assign it to a named `const` and pass the name: a composition root lists every dependency by name.
```

#### Which `new` is checked

Scope is decided by **binding**, not by the class name. A `new` is checked when the root identifier of
its callee (`X`, `ns` in `ns.Foo`, `deps` in `deps['X']`) has a **value binding** in the module: a value
import (named, default, namespace, `import x = require()`), a class, enum or namespace declaration, a
`const`/`let`/destructured variable, or a function parameter.

| Callee                                                                 | Result                                             |
| ---------------------------------------------------------------------- | -------------------------------------------------- |
| `new Set(a.map(f))`, `new Map(…)`, `new URL(…)`, `new Date(…)`         | skipped: a global                                  |
| `new globalThis.Foo(f())`, `new window.Foo(f())`                       | skipped: the root has no value binding             |
| `import { Map } from 'immutable'; new Map(a.map(f))`                   | checked: a local value shadows the global          |
| `type Set = number; new Set(a.map(f))`, `import type { URL } from 'x'` | skipped: a type is not a value                     |
| `declare class Foo {}`, `declare const Bar`, `declare global { … }`    | skipped: ambient, like a global                    |
| `const { InvokeCommand } = await import(m)`                            | checked: destructured third-party classes too      |
| `new this.Ctor(f())`, `new (pick())(f())`                              | skipped: no root identifier                        |
| `new (X as any)(f())`, `new X!(f())`                                   | skipped: the callee is wrapped, no root identifier |

A **value import of a Node builtin** is a binding like any other: `import { URL } from 'node:url';
new URL(base())` is checked. Use the global `URL`, or add `'^URL$'` to `ignoreClasses`.

A **thrown** `new` is skipped: `throw new ManagedError(format(e))` builds a value to throw, not a
dependency. TS wrappers are looked through (`throw new E(f()) as never`). Only a direct `throw` counts:
`const e = new ManagedError(format(e)); throw e` and `Promise.reject(new ManagedError(f()))` are checked.

Only **backend** packages are judged, with the type resolved as `service-files` resolves it. Test and
story files (`__tests__/`, `__stories__/`, `*.test|spec|stories.*`) and `.d.ts` files are skipped.

#### Known gap

A class expression is not entered, so its `extends f()`, computed keys, static blocks and decorators
are not inspected, although they run when the argument is built.

#### Why no autofix, and why not `no-restricted-syntax`

A hoist needs a variable name the rule would have to invent. It also moves evaluation ahead of the
callee and of the earlier arguments, and a member argument can be a getter. Fix each report by hand:
hoist the value to a named `const` directly above the statement, in argument order.

`no-restricted-syntax` matches selectors only. It cannot look through wrappers to the first call, and
it cannot tell a global `Set` from an imported `Set`.

The recommended preset enables it at `warn` for `**/*.{ts,js,mts,cts,mjs,cjs}`.

#### Options

| Option                     | Type       | Default                                     | Description                                                                           |
| -------------------------- | ---------- | ------------------------------------------- | ------------------------------------------------------------------------------------- |
| `ignoreClasses`            | `string[]` | `[]`                                        | Regex sources matched against the class name; a match skips the `new`.                |
| `allowCalls`               | `string[]` | `['Number', 'String', 'Boolean', 'BigInt']` | Bare-identifier callees admitted when all their arguments pass. Replaces the default. |
| `allowObjectPropertyCalls` | `boolean`  | `false`                                     | Exempts the property values of an object-literal argument.                            |
| `ignore`                   | `string[]` | `[]`                                        | Globs; the rule is skipped for matching files.                                        |

`ignoreClasses` holds regex sources: an exact name is `^Name$`, a suffix is `Command$`. The class name is
the identifier (`X`), the member property (`Foo` in `ns.Foo`, `X` in `deps['X']`), or else the root
name. No class name is in the default. An invalid regex throws when the rule starts.

`allowCalls` admits a call only when its callee is a **bare identifier** in the list **and** every
argument of that call passes on its own. `Number(redisCommandTimeout)` passes; `Number(getTimeout())`
and `Number.parseInt(x)` are refused. Because the list replaces the default, restate the coercions when
you add a pure wrap:

```js
'@wl/no-inline-constructor-args': [
  'warn',
  { allowCalls: ['Number', 'String', 'Boolean', 'BigInt', 'instrumentHttpClient'], ignoreClasses: ['Command$'] },
]
```

`allowObjectPropertyCalls: true` accepts `new Manager({ campaigns: new Store(gateway) })`: the key
already names the dependency. Spread properties (`{ ...makeDeps() }`) and computed keys stay checked.

### `no-is-function-prefix`

A function name never starts with `is`. The `is` prefix names a boolean **value**; a function that
returns a boolean starts with `has`.

```ts
// ❌ Incorrect
function isAdmin(user: User): boolean { … }
const isEmpty = (list: unknown[]) => list.length === 0
class Card {
  isOpen() { … }
}

// ✅ Correct
function hasAdminRole(user: User): boolean { … }
const hasNoItems = (list: unknown[]) => list.length === 0
const isAdmin = hasAdminRole(user)
class Card {
  hasOpenState() { … }
  get isOpen() { … }
}
```

The rule checks every place that declares a function name:

- a function declaration and a named function expression;
- a variable that holds an arrow function, a function expression, or `useCallback(…)`;
- a class method and a class property that holds a function (`#private` and `abstract` included);
- an object-literal method and a property that holds a function;
- an interface or type member that declares a function (`isOpen(): boolean`, `isOpen: () => boolean`).

A type guard (`(value): value is string`) is a function, so the rule reports it too.

The rule does not report a getter (it reads as a value), an `override` member (the base class owns
the name), a computed key, a parameter, a call, an import, or a `.d.ts` file.

No autofix: a rename touches every importer, and `has` + the old tail is only a start
(`isEmpty` → `hasNoItems`, not `hasEmpty`). The rule has no type information, so a variable that
receives a function from another call (`const isMatch = memoize(fn)`) passes.

#### Why not `naming-convention` or `no-restricted-syntax`

`@typescript-eslint/naming-convention` tells a function variable from a boolean variable only with
type information, and the shared config lints without it. `no-restricted-syntax` can match the same
nodes, but it is one rule with one static message and one disable id: it cannot name the function in
its message or exempt one name.

The recommended preset enables it at `error` for every source extension.

#### Options

| Option   | Type       | Default | Description                                                             |
| -------- | ---------- | ------- | ----------------------------------------------------------------------- |
| `allow`  | `string[]` | `[]`    | Exact names that keep the prefix, for a name an external contract owns. |
| `ignore` | `string[]` | `[]`    | Globs; the rule is skipped for matching files.                          |

### `no-public-api-export-all`

Forbid `export * from` in a **public API file**: `src/features/<name>/index.*`, and
`src/services/<domain>/index.*` in a backend package. A star re-export publishes every export of the
module, present and future, and two of them can collide on a name. The index names what it exports:

```ts
// ❌ Incorrect
export * from './services'
export * from './order.service.js'

// ✅ Correct
export { DailyDealContainer } from './containers/daily-deal-container'
export * as dailyDealsService from './services'
export { OrderService } from './order.service.js'
export type * from './types'
```

```
`export * from './services'` makes every export of that module part of the public API of feature `daily-deals`. Name the exports (`export { A } from './services'`), or publish the module under one name (`export * as dailyDealsService from './services'`). See /infra-kit:fe-architect for the feature public API.
```

`export * as name from` passes: one named binding cannot collide. `export type * from` passes too: it is
erased at build time. Only the index at the root of a feature or domain is judged — a nested barrel
(`features/<name>/services/index.ts`) is internal. e2e packages are skipped. No autofix: naming the exports
means reading the target module.

#### Options

| Option   | Type       | Default | Description                                    |
| -------- | ---------- | ------- | ---------------------------------------------- |
| `ignore` | `string[]` | `[]`    | Globs; the rule is skipped for matching files. |

### `e2e-file-layout`

Hold an **e2e package** to its file layout: specs are `*.spec.ts` at the root of a domain folder
(`src/tests/<domain>/` or `src/visual/<domain>/`), and every other file in a domain folder sits in
one of its subfolders — `pages/`, `fixtures/`, `mocks/`, `data/`, `lib/`. The file is reported once,
at the top, with where it belongs:

```
`edge-redirects.test.ts` uses `.test`. Rename it to `edge-redirects.spec.ts` — every Playwright spec in an e2e package is `*.spec.ts`.
`src/tests/ui/auth/login.spec.ts` nests a spec below its domain folder. Move it to `src/tests/ui/login.spec.ts`, or split the domain into two sibling domains if it holds too many specs.
`checkout.page.ts` sits in the root of domain `checkout`, which holds only `*.spec.ts`. Move it to `src/tests/checkout/pages/checkout.page.ts`.
```

The subfolder comes from the suffix: `.page` / `.component` → `pages/`, `.fixture` → `fixtures/`,
`.mock` → `mocks/`, `.data` → `data/`, anything else → `lib/`. Files outside `src/tests` and
`src/visual` (shared `src/pages/`, `src/setup/*.setup.ts`, `playwright.config.ts`) are not judged
beyond the spec checks; which `src/` folders may exist at all is
[`package-structure`](#package-structure)'s job. Packages of any other type are silent — the type is
resolved the same way `package-structure` resolves it.

```js
{
  rules: {
    '@wl/e2e-file-layout': 'error',
  },
}
```

#### Options

| Option   | Type       | Default | Description                                    |
| -------- | ---------- | ------- | ---------------------------------------------- |
| `ignore` | `string[]` | `[]`    | Globs; the rule is skipped for matching files. |

### `e2e-file-order`

Open every **e2e** source file with its main content, so a reader sees it right after the imports:
`*.page.ts` / `*.component.ts` open with the class, `*.fixture.ts` with the fixtures type and the
`export const test = base.extend<…>(…)` call, `*.spec.ts` with its first `test.*` call
(`test.describe`, `test.use`, `test.describe.configure`, …), `*.mock.ts` with its first exported
function. Constants, helpers and types declared between the imports and that anchor are reported by
name. A file under a `lib/` folder opens with its exports: a private declaration above any export
(an `export { … }` list counts) is reported the same way:

```
`CART_URL` sits between the imports and class `CartPage`. Move it below class `CartPage`: a page object file opens with its imports, then the class. The autofix moves it to the end of the file.
```

A `const` is not hoisted, so a binding read **while the module loads** stays above the anchor and is
not reported: a `describe` title, `test.use({…})`, a loop or `forEach` inside a `describe` body, a
`static` class field, an `extend` option default like `[DEFAULT_LOCALE, { option: true }]` — and
anything a kept binding reads. Reads inside `test(…)` bodies, hooks, fixture functions, methods and
instance fields run later and do not pin a binding. `--fix` moves the reported statements, with
their attached comments and in their original order, to the end of the file; a comment separated
from the statement by a blank line (a file overview) stays where it is. `*.data.ts` files and
packages of any other type are not judged.

```js
{
  rules: {
    '@wl/e2e-file-order': 'error',
  },
}
```

#### Options

| Option   | Type       | Default | Description                                    |
| -------- | ---------- | ------- | ---------------------------------------------- |
| `ignore` | `string[]` | `[]`    | Globs; the rule is skipped for matching files. |

### `e2e-page-object-member-order`

Order the members of an **e2e** page object class (`*.page.ts`, `*.component.ts`): fields, the
constructor, getters, public methods, then private methods. A private or protected getter counts as a
private method. A property is a field even when it holds an arrow function, since properties
initialize in source order. Each member out of place is reported with the one it follows:

```
The public method `goto` comes after the private method `waitForPageList` in class `Catalog2Page`. Order a page object: fields, constructor, getters, public methods, private methods.
```

`--fix` reorders the class body in one pass. The sort is stable, so members of one group keep their
relative order, and each member moves with its attached comments.

```js
{
  rules: {
    '@wl/e2e-page-object-member-order': 'error',
  },
}
```

#### Options

| Option   | Type       | Default | Description                                    |
| -------- | ---------- | ------- | ---------------------------------------------- |
| `ignore` | `string[]` | `[]`    | Globs; the rule is skipped for matching files. |

### `e2e-describe-order`

Order the body of every `test.describe` in an **e2e** spec: setup first (`test.use`,
`test.describe.configure`, `test.setTimeout`, `test.slow`, and `test.skip` / `fixme` / `fail` used
as a condition, not as a test), then hooks `beforeAll` → `beforeEach` → `afterEach` → `afterAll`,
then tests and nested describes. Statements that are not `test.*` calls are ignored.

```
`test.use` (setup) comes after `test('shows the total')` (test) in describe 'Cart'. Order a describe body: `test.use` / `test.describe.configure` / annotations, then hooks beforeAll → beforeEach → afterEach → afterAll, then tests and nested describes.
```

There is no autofix: moving `test.use({ … })` up past a `const` it reads would put the read in the
`const`'s TDZ.

```js
{
  rules: {
    '@wl/e2e-describe-order': 'error',
  },
}
```

#### Options

| Option   | Type       | Default | Description                                    |
| -------- | ---------- | ------- | ---------------------------------------------- |
| `ignore` | `string[]` | `[]`    | Globs; the rule is skipped for matching files. |

### `e2e-top-level-describe`

Hold an **e2e** spec to one top-level `test.describe`, with its setup, hooks and tests inside it:

```
`test.describe('Cart Mutations')` is top-level describe number 2 in this spec; the limit is 1. Move it to its own spec file, or nest it inside `test.describe('Cart')`.
`test.use` sits at the top level of the spec. Move it inside `test.describe('Cart')`: a spec holds one top-level describe, and its setup, hooks and tests live inside it.
Test 'shows the total' sits at the top level of the spec. Wrap the spec’s tests in a `test.describe` named after the feature they cover.
```

When the spec has exactly one top-level describe, `--fix` moves every top-level `test.use`,
`test.describe.configure`, hook and annotation to the start of its body, in source order and with
their attached comments; with one describe they apply to the same tests either way. An extra
describe or a top-level test needs a person: split the file, nest the describe, or wrap the tests.

```js
{
  rules: {
    '@wl/e2e-top-level-describe': ['error', { max: 1 }],
  },
}
```

#### Options

| Option   | Type       | Default | Description                                       |
| -------- | ---------- | ------- | ------------------------------------------------- |
| `max`    | `integer`  | `1`     | Top-level `test.describe` blocks a spec may hold. |
| `ignore` | `string[]` | `[]`    | Globs; the rule is skipped for matching files.    |

### `e2e-test-tags`

Restrict the tags on Playwright `test(…)` and `test.describe(…)` calls in an **e2e package** to an
allowed set — by default `@smoke`, `@readonly`, `@mocked`, `@slow`. Each unknown tag is reported on
its own string:

```
Tag `@mocking` is not an allowed e2e tag. Use one of `@smoke`, `@readonly`, `@mocked`, `@slow`; browsers, devices and environments are Playwright projects, not tags.
```

Only string literals in the `tag` property of the details object are judged (`{ tag: '@smoke' }`,
`{ tag: ['@smoke', '@readonly'] }`); a tag held in a shared constant is not resolved. `test.step`
and hooks carry no tags and are ignored.

```js
{
  rules: {
    '@wl/e2e-test-tags': ['error', { allowed: ['@smoke', '@readonly', '@mocked', '@slow', '@mobile'] }],
  },
}
```

#### Options

| Option    | Type       | Default                                       | Description                                      |
| --------- | ---------- | --------------------------------------------- | ------------------------------------------------ |
| `allowed` | `string[]` | `['@smoke', '@readonly', '@mocked', '@slow']` | The only tags allowed. Each must start with `@`. |

### `e2e-test-title`

Flag e2e test titles that open with `should`, and suggest the direct form — the title states the
behaviour and its observable outcome:

```
Test title "should reject an expired card" starts with `should`. State the behaviour and its observable outcome directly: "reject an expired card".
```

Only `test(…)` and its `only` / `skip` / `fixme` / `fail` forms with a plain-string title are
checked; `describe` and `test.step` titles are not. The recommended preset enables it as `error`:

```js
{
  rules: {
    '@wl/e2e-test-title': 'error',
  },
}
```

### `e2e-env-prefix`

Require the `E2E_` prefix on every environment variable an **e2e package** uses, its
`playwright.config.ts` included. The prefix shows who owns the variable, and it stops a suite from
depending on app config:

```
Environment variable `CLIENT_URL` has no `E2E_` prefix. An e2e package uses only `E2E_*` variables, so a suite never depends on app config; rename it here and in the env provider.
```

`CI` and `INFRA_KIT_E2E` are always allowed: the runner and infra-kit set them. The rule judges
`process.env.NAME`, `process.env['NAME']` and `const { NAME } = process.env`. It does not resolve a
computed name (`process.env[name]`). No autofix: the env provider must rename the variable too.

```js
{
  rules: {
    '@wl/e2e-env-prefix': ['error', { allow: ['THIRD_PARTY_API_KEY'] }],
  },
}
```

#### Options

| Option  | Type       | Default | Description                                                                 |
| ------- | ---------- | ------- | --------------------------------------------------------------------------- |
| `allow` | `string[]` | `[]`    | Exact names allowed without the prefix, on top of `CI` and `INFRA_KIT_E2E`. |

### `max-jsdoc-lines`

Cap the height of a JSDoc block. The block's **prose** and its **`@example` bodies**
get **two independent budgets**, so a long worked example never makes the
description look bloated — and never eats the room a description needs.

This rule caps the **whole block** at 15 lines.
[`max-jsdoc-summary-lines`](#max-jsdoc-summary-lines) caps the **first paragraph**
at 5. The two **compose rather than overlap** — a 40-line block whose summary is
two lines is a well-shaped long block, and a 7-line block that is one unbroken
paragraph is a badly-shaped short one. Do not unify them: this number is about
height, the other is about whether a reader can skim.

```ts
// ❌ Incorrect — 8 lines of contract wrapped around a 35-line `@example`
/**
 * Extracts the first argument type from a WritableAtom's write function.
 *
 * @example
 * … 33 more lines walking through a whole feature …
 */
export type ExtractAtomActionArgs<T> = …

// ✅ Correct — the smallest call that teaches usage; the walkthrough moves to a test
/**
 * Extracts the first argument type from a WritableAtom's write function.
 *
 * @example
 * type Action = ExtractAtomActionArgs<typeof counterAtom>
 * // → { type: 'increment' } | { type: 'set'; value: number }
 */
export type ExtractAtomActionArgs<T> = …
```

**Every JSDoc-shaped block comment is measured**, not just the ones attached to a
function. The rule iterates the file's comments and treats
`comment.type === 'Block' && comment.value.startsWith('*')` as JSDoc — so blocks
above a `type`, an `interface`, a bare `const`, or a statement inside a function
body are all covered. That is deliberate: a rule driven by node types needs an
anchor allowlist, which is exactly how `jsdoc/match-description` ends up not
covering `type` and `interface` declarations. `/* eslint-disable … */` is not a
JSDoc block (its text starts with a space, not `*`) and is never measured.

Counting rules:

- **Total** is `end.line - start.line + 1` — the `/**` and closing lines included.
- **`@example` bodies** run from each `@example` line (inclusive) to the next line
  that opens a tag; an `@example` that is the block's last tag therefore runs
  through the closing line. Multiple `@example` bodies **sum**.
- **Prose is the remainder** (`total - example`), so the two budgets partition the
  block exactly. `@param`/`@returns`/`@throws` lines charge the prose budget.
- **Both budgets can report on the same block** — they are checked independently.

**Why two budgets.** `@wl/require-jsdoc-example` _mandates_ an `@example` on
functions at cognitive complexity ≥ 12. If a rule-mandated example were charged
against the prose budget, those functions could be pushed into a state with no
compliant answer. Charging examples to their own budget is the contract that
keeps the two rules from deadlocking; it is pinned by an integration test.

#### Options

| Option            | Default                                              | Description                                              |
| ----------------- | ---------------------------------------------------- | -------------------------------------------------------- |
| `maxLines`        | `15`                                                 | Prose ceiling — total lines minus the `@example` bodies. |
| `maxExampleLines` | `10`                                                 | Combined ceiling for the block's `@example` bodies.      |
| `exemptTags`      | `['fileoverview', 'module', 'packageDocumentation']` | Tags that exempt a block entirely.                       |

Only counts strictly greater than a ceiling report (`lines === max` is allowed).

```js
{
  rules: {
    '@wl/max-jsdoc-lines': ['warn', { maxLines: 20, maxExampleLines: 12 }],
  },
}
```

#### The `@fileoverview` escape hatch

File-level architectural rationale is the documentation most worth keeping, and
it is naturally long. Tag such a block with `@fileoverview` (or `@module` /
`@packageDocumentation`) and the rule skips it entirely — **any** tag in
`exemptTags` exempts the **whole** block, both budgets.

```ts
/**
 * @fileoverview Why this module exists, and the three constraints it balances.
 *
 * … 50 more lines of rationale, deliberately kept …
 */
```

There is **no positional exemption** — being the first block in the file exempts
nothing. Position exempts by luck: a file-level block whose next statement is
`let readers = 0` rather than an `import` would be missed by any "precedes the
first import" spelling, while a 30-line block documenting the first exported
class would be exempted for no reason at all. A declared tag is greppable,
reviewable, and cannot silently widen. The `tooManyLines` message names the tag
inline so the fix is visible at the point of failure.

A trailing block at the end of a file, with no token after it, is skipped as
degenerate input (an EOF guard — the rule never resolves the symbol a block
documents).

#### Not fixable, deliberately

There is no autofix, and there will not be one: shortening a block means
deleting sentences, and the longest blocks in a codebase are usually its most
valuable documentation. The part of this problem that _is_ mechanically fixable —
blank-line padding and `{type}` annotations — is already handled by
`jsdoc/tag-lines` and `jsdoc/no-types`, which do have fixers. Run those first;
what remains is a judgement call for a human.

#### Caveat

The `@example` scan ends a body at any line starting with `@`, so a decorator
(`@Injectable`) written inside an `@example` would truncate the body early and
under-count it. A scan of every `@example` in the codebase found no such line, so
this is correct today — but it is a measured constraint, not a guarantee.

### `max-jsdoc-summary-lines`

Cap the height of a JSDoc block's **summary paragraph** — the first thing a reader
sees. The requirement this encodes is that the essence of a comment should be
graspable in **3 to 5 lines**; the default ceiling is the loose end of that range.

```ts
// ❌ Incorrect — six unbroken lines before the reader learns anything they can act on
/**
 * Resolves the dev proxy for a package by walking the preset table, falling back
 * to the launched backend set, then to the cloud gateway, honouring an explicit
 * pin where one exists, and finally writing the chosen source into the dev
 * context fragment so the vite plugin can re-resolve it without a restart, which
 * matters because the plugin watches that directory rather than the config file
 * and would otherwise bake the proxy at config load.
 */
export const resolveProxy = () => {}

// ✅ Correct — one glance, a blank line, then the detail
/**
 * Resolves the dev proxy for a package: preset pin, then launched backends, then
 * the cloud gateway.
 *
 * The chosen source is written to the dev-context fragment rather than returned,
 * because the vite plugin watches that directory and would otherwise bake the
 * proxy at config load.
 */
export const resolveProxy = () => {}
```

**Composes with [`max-jsdoc-lines`](#max-jsdoc-lines), does not overlap it.** That
rule caps the **whole block** at 15 lines; this one caps the **first paragraph**
at 5. A block can satisfy either and fail the other, and both are worth having:
one is about height, the other about whether the block can be skimmed. Do not
unify them into a single budget.

Counting rules:

- **The summary** runs from the block's first prose line to the first blank line
  or the first `@tag` line, whichever comes first.
- **Leading gutter-only lines are skipped**, so the paragraph starts wherever the
  prose does.
- **Delimiter lines are not counted.** The `/**` opener and the closing line carry
  no prose. This is the one place the count differs from `max-jsdoc-lines`, which
  measures visual height and so counts them.
- **A block with no blank line and no tags is one paragraph end to end**, so its
  whole prose body is the summary.
- **A block that opens with a tag has a zero-line summary** and can never report.
  `@param`-only blocks are a contract, not a description.
- Only counts strictly greater than the ceiling report (`lines === max` is
  allowed).

#### Options

| Option            | Default                                              | Description                                                                              |
| ----------------- | ---------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `maxSummaryLines` | `5`                                                  | Prose ceiling for the summary paragraph.                                                 |
| `exemptTags`      | `['fileoverview', 'module', 'packageDocumentation']` | Tags that exempt a block entirely. Same list as `max-jsdoc-lines`, so one tag does both. |

```js
{
  rules: {
    '@wl/max-jsdoc-summary-lines': ['warn', { maxSummaryLines: 3 }],
  },
}
```

#### Calibration

51 of the 2,171 JSDoc blocks in `apps/infra-kit/cli/src` exceed 5 summary lines
(measured 2026-09-05; `docs/comment-review-skill-plan.md` §9). That is 2.3% of
linted blocks — the same order as `max-jsdoc-lines`'s 2.12%, which is to say a
normal lint-rule yield rather than a codebase-wide sweep.

#### Not fixable, deliberately

There is no autofix. The mechanical fix — insert a blank line after line 5 —
splits a paragraph at an arbitrary point and produces a summary that reads as
truncated. Deciding what belongs in the first glance is judgement, and the same
reasoning that keeps `max-jsdoc-lines` unfixable applies here.

Module-level rationale is exempted the same way: tag the block `@fileoverview`
(or `@module` / `@packageDocumentation`). There is no positional exemption, and
the message names the tag inline so the escape hatch is visible at the point of
failure.

### `require-jsdoc-example`

Graduated JSDoc requirement driven by **cognitive complexity**: at or above `minComplexity` a named
top-level function must carry a leading JSDoc block, and at or above `exampleComplexity` that block
must also include an `@example` tag. Functions below the first threshold are left alone — the rule
asks for documentation where a reader needs it, not everywhere.

```ts
// ❌ Incorrect — complexity 13, no JSDoc at all
export const resolveRoute = (ctx: Ctx) => { /* nested branches, loops, early returns … */ }

// ✅ Correct — a block, and because 13 ≥ 12, a worked `@example`
/**
 * Pick the route for a request, honouring locale, redirects and the fallback page.
 *
 * @example
 * resolveRoute({ path: '/he/deals', locale: 'he' }) // → { page: 'deals', locale: 'he' }
 */
export const resolveRoute = (ctx: Ctx) => { … }
```

Targets are named `function` declarations and `const name = () => …` / `function` expressions at the
top level, with or without an `export` wrapper; the JSDoc may sit on the declaration or on the
`export` statement. Complexity is the same cognitive-complexity metric `sonarjs` uses. The
recommended preset ships this rule at `warn` in its own `**/*.{ts,tsx}` block, because the functions
it targets overwhelmingly live in plain `.ts` modules.

#### Options (all optional)

| Option              | Default | Description                                                                         |
| ------------------- | ------- | ----------------------------------------------------------------------------------- |
| `minComplexity`     | `8`     | Cognitive complexity at or above which a function must carry a leading JSDoc block. |
| `exampleComplexity` | `12`    | Cognitive complexity at or above which that block must also include an `@example`.  |
| `paths`             | `[]`    | Restrict the rule to files matching these globs.                                    |
| `ignore`            | `[]`    | Skip files matching these globs (takes precedence over `paths`).                    |

The `@example` bodies this rule mandates are charged to their own budget by
[`max-jsdoc-lines`](#max-jsdoc-lines), so satisfying one rule can never violate the other.
