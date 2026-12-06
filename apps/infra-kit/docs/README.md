# @slip-stream-kit/docs

Monorepo documentation engine built with [Fumadocs](https://fumadocs.dev) on
[TanStack Start](https://tanstack.com/start). It aggregates Markdown/MDX docs **in place** from
across a pnpm monorepo (no copying) and prerenders a fully static site for S3 hosting.

The engine renders only: it holds the routes, the Vite and fumadocs config, the aggregation,
the path→slug logic and the components, but no pages and no deploy code. A caller package
(`packages/docs` in each repo) owns the pages and runs the engine.

## Usage

Add a caller package, `packages/docs`, to the repo:

```text
packages/docs/
  package.json
  content/
    index.mdx        → /docs
    guide/setup.md   → /docs/guide/setup
  deploy.ts          → the docs-fe deploy (see below)
  .gitignore         → .output .nitro .source .tanstack node_modules
```

```jsonc
// packages/docs/package.json
{
  "name": "@pkg/docs",
  "private": true,
  "type": "module",
  "scripts": {
    "dev": "docs-engine dev --content content --out .output",
    "build": "docs-engine build --content content --out .output",
    "clean-artifacts": "rm -rf .output .nitro node_modules/.nitro",
  },
  "dependencies": {
    "@slip-stream-kit/docs": "^0.54.0",
    "@tanstack/react-router": "1.170.46",
    "@tanstack/react-start": "1.170.0",
    "react": "19.3.1",
    "react-dom": "19.3.1",
  },
}
```

`docs-engine` runs from the caller's directory:

- `--content <dir>` — the caller's own pages; `<dir>/index.mdx` is `/docs`, `<dir>/a/b.md` is
  `/docs/a/b`. Nothing else in the caller dir is published, not even a `docs/` dir in it; a `docs/`
  dir inside `<dir>` is an ordinary content path. Its path segments use only letters, digits,
  `-`, `_` and `.`.
- `--out <dir>` — the build output; the static site is `<dir>/public`. `build` copies the SPA
  shell `_shell.html` to `index.html` and fails when it is missing. The build empties this dir, so
  it must not overlap `--content` and must be absent, empty, or an earlier engine output (it holds
  `nitro.json`).
- `--port <n>` — the dev server port (default `3030`).

Both paths resolve against the caller and must stay inside it. The Vite root is the caller, so
every generated file (`.source`, `.tanstack`, `.nitro`, `node_modules/.vite`, the output) lands
there; the engine dir is never written, so the engine can sit read-only in the pnpm store.

### Peers

Vite resolves `react`, `react-dom`, `@tanstack/react-start` and `@tanstack/react-router` from its
root, so the caller must install them itself:

- `@tanstack/react-start` `1.170.0` and `@tanstack/react-router` `1.170.46` — exact versions. The
  engine relies on Start plugin internals (a root-relative `srcDirectory`, prerender re-reading
  the config file) that another version can change.
- `react` and `react-dom` `^19.2.0` — any 19.x from 19.2; keep the two on the same exact version.

`docs-engine` checks each peer before it starts (the exact version for a pinned peer, the major
for a caret range) and exits 1 naming the package, the installed version and the wanted one.

## How aggregation works

`src/lib/docs-aggregation.ts` is the single source of truth (node-only; build/server config) for:

- **What is published** — any `.md`/`.mdx` file (a directory named `*.md` is walked, not
  published) under a `docs/` directory below an app or package dir (`apps/*/**/docs`,
  `packages/*/**/docs`), plus the caller's `--content` dir.
- **URLs** — file paths are mapped to clean, package-grouped slugs
  (e.g. `apps/ai/agent/docs/draft.md` → `/docs/ai-agent/draft`).
  A frontmatter `slug:` overrides it. Two docs that resolve to the same URL fail the build with
  both files named; rename one or give it a `slug:`.
- **Prerendering** — every doc URL is enumerated and seeded into the static build.

The repo root is found by walking up from the caller to `pnpm-workspace.yaml`.

`src/routeTree.gen.ts` is committed only for the engine's own `tsc`; a build generates its route
tree in `<caller>/.tanstack`.

Pure path→slug logic lives in `src/lib/slugs.ts` (no `node:fs`), so it can be bundled into the
client via the fumadocs loader without leaking node built-ins into the browser bundle.

### Adding docs

1. Create a `docs/` directory in your app or package (e.g. `packages/my-pkg/docs/`).
2. Add a `.md`/`.mdx` file. `title`/`description` frontmatter is optional.
3. Rebuild — the page appears under its package group in the sidebar.

## Deploying to S3 (static)

The build runs in SPA mode with prerendering enabled, so the output is fully static — no Node
server is required at runtime. The static assets (SPA shell + prerendered pages) are emitted to
`<out>/public`, with `index.html` copied from `_shell.html`.

The engine holds no deploy code. The caller's `packages/docs/deploy.ts` is the repo's `docs-fe`
deploy, run by `infra-kit deploy-run docs-fe`. It calls `deployFrontendUi` from the infra-kit
deploy toolkit with `prune: false`: the pages live all over the monorepo, so the build must run on
the full checkout, never on a `turbo prune` output (which keeps only the caller's dependency graph
and builds an empty site). It builds `@pkg/docs`, syncs `packages/docs/.output/public` to the
bucket and invalidates CloudFront.

```ts
// infra-kit.deploy.ts
services: { 'docs-fe': { deploy: 'packages/docs/deploy.ts' } },
```

Configure the bucket/CloudFront for SPA fallback: serve existing static files as-is and rewrite
remaining 404s to `/_shell.html` so client-side routes resolve.

## Developing the engine

```bash
pnpm --filter @slip-stream-kit/docs ts-check   # regenerates .source first
pnpm --filter @slip-stream-kit/docs test
pnpm --filter @slip-stream-kit/docs build      # dist/: the bin + config bundles, app sources as written
```

The packed engine runs from `dist/`: the bin, the Vite config factory and the fumadocs config are
compiled JS (Node does not strip types under `node_modules`); routes, components and styles ship
as TSX/CSS for Vite. `src/engine/client-deps.ts` lists every bare client import for Vite to
prebundle through the engine; without it a store-installed engine loads two copies of
fumadocs-core in dev.
