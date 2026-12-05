/**
 * Every bare package the engine's client code imports, prebundled as `<engine> > <id>`.
 *
 * Installed from npm, the engine lives under `node_modules`, and Vite's dep scanner does not
 * crawl it: modules reached through `@/` are served raw while route imports are prebundled, so
 * the page runs two copies of fumadocs-core ("You need to wrap your application inside
 * FrameworkProvider"). Peers are left out: TanStack Start prebundles them itself.
 * `__tests__/client-deps.test.ts` scans `src` so this list cannot drift from the imports.
 */
export const ENGINE_CLIENT_DEPS = [
  '@tanstack/start-static-server-functions',
  'fumadocs-core/search/client',
  'fumadocs-core/source/client',
  'fumadocs-ui/components/dialog/search',
  'fumadocs-ui/layouts/docs',
  'fumadocs-ui/layouts/docs/page',
  'fumadocs-ui/layouts/home',
  'fumadocs-ui/layouts/home/not-found',
  'fumadocs-ui/mdx',
  'fumadocs-ui/provider/tanstack',
  // Imported by the generated `<caller>/.source/browser.ts`, not by `src`.
  'fumadocs-mdx/runtime/browser',
]
